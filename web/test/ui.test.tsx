import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallHost } from '../src/App';
import { ApiError } from '../src/lib/api';
import type { EnvCheck } from '../src/lib/env';
import type { RecordingLink } from '../src/lib/types';
import type { RecordingApi } from '../src/ui/screens';
import { domErr, FakeServer, makeRig, settle, type Rig } from './fakes';

// React's act() schedules work with setImmediate/MessageChannel: faking those deadlocks it, so only fake what the app uses.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] }); vi.setSystemTime(new Date('2026-01-01T00:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

const noRecordings: RecordingApi = { list: () => Promise.reject(new Error('404')), remove: async () => 0 };

function mount(o: { srv?: FakeServer; env?: EnvCheck; recordings?: RecordingApi; strict?: boolean; setup?: (r: Rig) => void } = {}) {
  const srv = o.srv ?? new FakeServer();
  const rigs: Rig[] = [];
  const create = () => { const r = makeRig({ srv, env: o.env }); o.setup?.(r); rigs.push(r); return r.ctl; };
  const ui = <CallHost sessionId="sess-1" create={create} recordings={o.recordings ?? noRecordings} returnUrl={null} allowAudioOnly />;
  const view = render(o.strict === false ? ui : <StrictMode>{ui}</StrictMode>);
  // NOT user-event: RTL's asyncWrapper waits on a (faked) setTimeout under vitest fake timers and never resumes.
  const user = { click: async (el: Element): Promise<void> => { await act(async () => { fireEvent.click(el); await settle(0); }); } };
  const live = (): Rig => rigs[rigs.length - 1]!;
  const advance = async (ms: number): Promise<void> => { await act(async () => { await settle(ms); }); };
  return { srv, rigs, live, user, view, advance };
}

async function joinViaUi(m: ReturnType<typeof mount>): Promise<void> {
  await m.advance(10);
  await m.user.click(screen.getByRole('checkbox'));
  await m.user.click(screen.getByRole('button', { name: /join call/i }));
  await m.advance(10);
}

describe('lobby (consent + device check)', () => {
  it('Join stays disabled until the recording consent box is ticked', async () => {
    const m = mount(); await m.advance(10);
    const join = screen.getByRole('button', { name: /join call/i });
    expect(join).toBeDisabled();
    await m.user.click(screen.getByRole('checkbox', { name: /recorded/i }));
    expect(join).toBeEnabled();
  });

  it('StrictMode (mount-unmount-mount): clicking Join joins exactly once', async () => {
    const m = mount(); await joinViaUi(m);
    expect(m.srv.calls.token).toBe(1);
    expect(m.rigs.flatMap((r) => r.rooms)).toHaveLength(1);
    expect(screen.getByText(/waiting for partner/i, { selector: '.label' })).toBeInTheDocument();
  });

  it('camera blocked: tells the user which device and how to fix it; mic works so audio-only join is offered', async () => {
    const m = mount({ setup: (r) => { r.media.fail = { camera: domErr('NotAllowedError') }; r.media.permission.camera = 'denied'; } });
    await m.advance(10);
    await m.user.click(screen.getByRole('checkbox'));
    await m.user.click(screen.getByRole('button', { name: /allow camera and microphone/i }));
    await m.advance(10);
    expect(screen.getByText(/browser is blocking the camera/i)).toBeInTheDocument();
    expect(screen.getByText(/set Camera and Microphone to "Allow"/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /join with audio only/i })).toBeEnabled();
  });

  it('both blocked: Join is disabled and the explanation is shown', async () => {
    const m = mount({ setup: (r) => { r.media.fail = { camera: domErr('NotAllowedError'), microphone: domErr('NotAllowedError') }; r.media.permission = { camera: 'denied', microphone: 'denied' }; } });
    await m.advance(10);
    await m.user.click(screen.getByRole('button', { name: /allow camera and microphone/i }));
    await m.advance(10);
    expect(screen.getByText(/browser is blocking the microphone/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /join/i })).toBeDisabled();
  });

  it('refresh mid-call: offers "Rejoin call" with the time left, no consent box again', async () => {
    const srv = new FakeServer(); srv.startNow(); srv.me.consented = true;
    const m = mount({ srv }); await m.advance(10);
    expect(screen.getByRole('heading', { name: /still running/i })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole('button', { name: /rejoin call/i })).toBeEnabled();
  });

  it('second tab: a clear message and a retry', async () => {
    const m = mount({ setup: (r) => { r.tab.free = false; } });
    await joinViaUi(m);
    expect(screen.getByText(/session open in another tab/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });
});

describe('unsupported', () => {
  it('in-app browser: asks to open in Chrome/Safari and offers to copy the link', async () => {
    const m = mount({ env: { ok: false, reason: 'in_app_browser', app: 'Instagram', browser: 'other' } }); await m.advance(10);
    expect(screen.getByRole('heading', { name: /open this link in chrome or safari/i })).toBeInTheDocument();
    expect(screen.getByText(/inside the Instagram app/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /copy link/i })).toBeInTheDocument();
  });
  it('http page: says https is required', async () => {
    mount({ env: { ok: false, reason: 'insecure_context', browser: 'chrome' } }); await act(async () => { await settle(10); });
    expect(screen.getByRole('heading', { name: /secure connection required/i })).toBeInTheDocument();
  });
});

describe('call screen', () => {
  it('shows the server-driven countdown, accessible controls, and the partner flow', async () => {
    const m = mount(); await joinViaUi(m);
    expect(screen.queryByRole('timer')?.textContent).toMatch(/waiting for partner/i);
    m.srv.startNow(); await m.advance(2100);
    const timer = screen.getByRole('timer', { name: /time left/i });
    expect(within(timer).getByText(/seconds left/i)).toBeInTheDocument();
    expect(timer.textContent).toMatch(/2[0-3]/);
    // time passes: countdown goes down purely from the server clock
    await m.advance(10_000);
    expect(Number(timer.querySelector('.digits')!.textContent)).toBeLessThanOrEqual(13);
  });

  it('mic / camera toggles are labelled, keyboard operable, and reflect state (aria-pressed)', async () => {
    const m = mount(); await joinViaUi(m);
    const mic = screen.getByRole('button', { name: 'Mute microphone' });
    expect(mic).toHaveAttribute('aria-pressed', 'false');
    expect(mic.tagName).toBe('BUTTON'); // a real <button>: Tab/Enter/Space work natively, no custom key handling to get wrong
    await m.user.click(mic); await m.advance(10);
    expect(screen.getByRole('button', { name: 'Unmute microphone' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Turn camera off' })).toBeInTheDocument();
  });

  it('reconnecting banner is announced; never a silent frozen screen', async () => {
    const m = mount(); await joinViaUi(m);
    m.srv.startNow(); await m.advance(2100);
    act(() => { m.live().room().emit({ type: 'reconnecting' }); });
    expect(screen.getByText(/reconnecting\.\.\.|reconnecting…/i)).toBeInTheDocument();
    expect(screen.getByText(/timer keeps running/i)).toBeInTheDocument();
    act(() => { m.live().room().emit({ type: 'reconnected' }); });
    expect(screen.queryByText(/timer keeps running/i)).toBeNull();
  });

  it('partner muted / camera off is shown', async () => {
    const m = mount(); await joinViaUi(m);
    m.srv.startNow(); await m.advance(2100);
    act(() => {
      const room = m.live().room();
      room.emit({ type: 'partner_joined' });
      room.emit({ type: 'remote', remote: { hasVideo: true, hasAudio: true, micMuted: true, camMuted: true, videoKey: 'v', audioKey: 'a', attachVideo: () => () => undefined, attachAudio: () => () => undefined } });
    });
    expect(screen.getByText('Partner muted')).toBeInTheDocument();
    expect(screen.getByText('Camera off', { selector: '.partner-flags span' })).toBeInTheDocument();
  });

  it('Leave needs a second tap, then shows the end screen', async () => {
    const m = mount(); await joinViaUi(m);
    m.srv.startNow(); await m.advance(2100);
    await m.user.click(screen.getByRole('button', { name: 'Leave the call' }));
    expect(m.srv.calls.leave).toBe(0);
    await m.user.click(screen.getByRole('button', { name: 'Confirm: leave the call' }));
    await m.advance(10);
    expect(screen.getByRole('heading', { name: /you left the session/i })).toBeInTheDocument();
  });

  it('audio blocked by autoplay policy: a visible button to enable sound', async () => {
    const m = mount({ setup: (r) => r.onRoom((room) => { room.startAudioError = new Error('blocked'); }) });
    await joinViaUi(m);
    await m.user.click(screen.getByRole('button', { name: /tap to enable sound/i }));
  });

  it('unmount mid-call releases everything and leaves no timers', async () => {
    const m = mount({ strict: false }); await joinViaUi(m);
    m.srv.startNow(); await m.advance(2100);
    const rig = m.live();
    m.view.unmount(); await settle(5000);
    expect(rig.room().disconnected).toBeGreaterThan(0);
    expect(rig.media.acquired.every((t) => t.stopped)).toBe(true);
    expect(rig.tab.held).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('end screen', () => {
  it('completed: shows the result, polls for the recording, then offers it (and deletion on a second tap)', async () => {
    const srv = new FakeServer(); srv.end('COMPLETED');
    const link: RecordingLink = { id: 'r1', kind: 'PARTICIPANT', url: 'https://files.test/r1.mp4', expiresInSec: 120, durationMs: 25000, sizeBytes: 1000 };
    const list = vi.fn().mockRejectedValueOnce(new Error('404')).mockRejectedValueOnce(new Error('404')).mockResolvedValue([link]);
    const remove = vi.fn(async () => 1);
    const m = mount({ srv, recordings: { list, remove } }); await m.advance(10);
    expect(screen.getByRole('heading', { name: /session complete/i })).toBeInTheDocument();
    expect(screen.getByText(/processing your recording/i)).toBeInTheDocument();
    await m.advance(7000);
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(3);
    const a = screen.getByRole('link', { name: /open recording/i });
    expect(a).toHaveAttribute('href', link.url);
    expect(a).toHaveAttribute('rel', expect.stringContaining('noopener'));
    await m.user.click(screen.getByRole('button', { name: /delete my recording/i }));
    expect(remove).not.toHaveBeenCalled();
    await m.user.click(screen.getByRole('button', { name: /tap again to delete/i }));
    await m.advance(10);
    expect(remove).toHaveBeenCalledOnce();
    expect(screen.getByText(/recording was deleted/i)).toBeInTheDocument();
  });

  it.each([
    ['NO_SHOW', 'NO_SHOW', /partner did not join/i, /find another partner/i],
    ['USER_LEFT', 'ENDED', /your partner left/i, /find another partner/i],
    ['RECORDING_FAILED', 'ENDED', /could not be recorded/i, /back to app/i],
  ] as const)('%s', async (reason, status, title, action) => {
    const srv = new FakeServer(); srv.end(reason, status);
    const m = mount({ srv }); await m.advance(10);
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: action })).toBeInTheDocument();
  });

  it('error with retry: shows the code for support and a Try again that works', async () => {
    const srv = new FakeServer();
    const m = mount({ srv, setup: (r) => { r.srv.failures.getSession = [0, 1, 2, 3].map(() => new ApiError(0, 'NETWORK')); } });
    await m.advance(10_000);
    expect(screen.getByRole('heading', { name: /no connection to the server/i })).toBeInTheDocument();
    expect(screen.getByText(/error code: NETWORK/i)).toBeInTheDocument();
    await m.user.click(screen.getByRole('button', { name: /try again/i })); await m.advance(10);
    expect(screen.getByRole('heading', { name: /ready to join/i })).toBeInTheDocument();
  });
});
