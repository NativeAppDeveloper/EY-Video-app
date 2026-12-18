import type { BrowserName, UnsupportedReason } from './env';
import type { ErrorCode, MediaIssue, Outcome } from './types';

/** Must match the backend CONSENT_TEXT_VERSION: change both together when the wording changes. */
export const CONSENT_TEXT =
  'I agree that this video session, including my video and voice and my partner\'s, will be recorded and stored securely, ' +
  'and used only for the purpose of this service. I can ask for my recording to be deleted.';

export interface Copy { title: string; body: string }

export const ERROR_COPY: Record<ErrorCode, Copy> = {
  UNSUPPORTED_BROWSER: { title: 'Please update your browser', body: 'This browser cannot run video calls. Use the latest Chrome, Edge, Firefox or Safari (14.1 or newer).' },
  IN_APP_BROWSER: { title: 'Open this link in Chrome or Safari', body: 'Video calls do not work inside in-app browsers (Instagram, WhatsApp, Facebook and similar). Open this page in Chrome or Safari.' },
  INSECURE_CONTEXT: { title: 'Secure connection required', body: 'Camera and microphone only work on secure (https) pages. Please open the https:// version of this link.' },
  AUTH_MISSING: { title: 'Please sign in again', body: 'We could not tell who you are. Go back to the app and open the session again.' },
  AUTH_EXPIRED: { title: 'Your sign-in expired', body: 'Go back to the app and open the session again.' },
  SESSION_FORBIDDEN: { title: 'This session is not available to you', body: 'It does not exist or belongs to someone else. Check the link or go back to the app.' },
  SESSION_NOT_JOINABLE: { title: 'This session is already over', body: 'It can no longer be joined.' },
  TOKEN_LIMIT: { title: 'Too many attempts', body: 'You tried to join too many times. Please go back to the app and start a new session.' },
  NETWORK: { title: 'No connection to the server', body: 'Check your internet connection and try again.' },
  SERVER: { title: 'Something went wrong on our side', body: 'Please try again in a moment.' },
  TOKEN_FAILED: { title: 'Could not get permission to join', body: 'We could not reach the server to join the call. Check your connection and try again.' },
  CONNECT_FAILED: { title: 'Could not connect to the call', body: 'The video connection failed. Check your connection (a VPN or strict firewall can block video) and try again.' },
  CONNECTION_LOST: { title: 'You lost your connection', body: 'We could not reconnect you to the call. If the session is still running you can try to rejoin.' },
  DUPLICATE_TAB: { title: 'Session open in another tab', body: 'This session is already open in another tab or window of this browser. Close it, then try again.' },
  DUPLICATE_DEVICE: { title: 'Session opened on another device', body: 'You joined this session from somewhere else, so this screen was disconnected. Continue on the other device.' },
  PERMISSION_DENIED: { title: 'Camera or microphone not allowed', body: 'Allow access to continue.' },
  PERMISSION_BLOCKED: { title: 'Camera or microphone is blocked', body: 'Your browser is blocking access for this site.' },
  NO_MICROPHONE: { title: 'No microphone found', body: 'Plug in or enable a microphone to join.' },
  MICROPHONE_IN_USE: { title: 'Microphone is busy', body: 'Another app is using your microphone.' },
  UNKNOWN: { title: 'Something went wrong', body: 'Please try again.' },
};

export function unsupportedCode(r: UnsupportedReason | undefined): ErrorCode {
  return r === 'in_app_browser' ? 'IN_APP_BROWSER' : r === 'insecure_context' ? 'INSECURE_CONTEXT' : 'UNSUPPORTED_BROWSER';
}

const WHERE: Record<BrowserName, string> = {
  chrome: 'Click the camera/lock icon at the left of the address bar, set Camera and Microphone to "Allow", then reload the page.',
  edge: 'Click the lock icon at the left of the address bar, set Camera and Microphone to "Allow", then reload the page.',
  firefox: 'Click the camera/microphone icon at the left of the address bar, remove the "Blocked" entries, then reload and allow when asked.',
  safari: 'Safari menu > Settings for This Website: set Camera and Microphone to "Allow", then reload. On iPhone: the "aA" button > Website Settings.',
  other: 'Open your browser\'s site settings for this page, allow Camera and Microphone, then reload.',
};

/** Human text for one device problem. `fix` = extra how-to lines. */
export function mediaIssueCopy(i: MediaIssue, browser: BrowserName): { title: string; fix: string | null; canAskAgain: boolean } {
  const what = i.kind === 'camera' ? 'camera' : 'microphone';
  switch (i.problem) {
    case 'blocked': return { title: `Your browser is blocking the ${what}.`, fix: WHERE[browser], canAskAgain: false };
    case 'denied': return { title: `Access to the ${what} was denied.`, fix: WHERE[browser], canAskAgain: false };
    case 'dismissed': return { title: `You closed the ${what} permission prompt.`, fix: 'Press the button again and choose "Allow".', canAskAgain: true };
    case 'not_found': return { title: `No ${what} found.`, fix: `Plug in or enable a ${what}, then press "Check again".`, canAskAgain: true };
    case 'in_use': return { title: `Your ${what} is being used by another app.`, fix: 'Close other apps or tabs that use it (video calls, camera apps), then press "Check again".', canAskAgain: true };
    case 'unplugged': return { title: `Your ${what} was disconnected.`, fix: `Plug it back in or pick another one.`, canAskAgain: true };
    default: return { title: `The ${what} could not be started.`, fix: 'Reload the page or try another device.', canAskAgain: true };
  }
}

export interface OutcomeCopy { title: string; body: string; tone: 'good' | 'neutral' | 'bad'; /** primary action label */ action: string }

export const OUTCOME_COPY: Record<Outcome, OutcomeCopy> = {
  completed: { title: 'Session complete', body: 'Great job! Your session finished.', tone: 'good', action: 'Done' },
  no_show: { title: 'Your partner did not join', body: 'The wait time ran out before your partner arrived. You were not charged for a session.', tone: 'neutral', action: 'Find another partner' },
  left_by_me: { title: 'You left the session', body: 'The session has ended.', tone: 'neutral', action: 'Done' },
  partner_left: { title: 'Your partner left', body: 'The session ended because your partner left the call.', tone: 'neutral', action: 'Find another partner' },
  connection_lost: { title: 'You lost your connection', body: 'You were offline for too long and the session ended.', tone: 'bad', action: 'Back to app' },
  partner_connection_lost: { title: 'Your partner lost their connection', body: 'They could not reconnect in time, so the session ended.', tone: 'neutral', action: 'Find another partner' },
  recording_failed: { title: 'The session could not be recorded', body: 'Something went wrong with the recording, so the session was stopped. Please try again.', tone: 'bad', action: 'Back to app' },
  cancelled: { title: 'The session was cancelled', body: 'It ended before it started.', tone: 'neutral', action: 'Back to app' },
  failed: { title: 'The session ended unexpectedly', body: 'Something went wrong on our side. Please try again.', tone: 'bad', action: 'Back to app' },
  unconfirmed: { title: 'The session is over', body: 'Time ran out. We could not reach the server to confirm the final result, but you have been disconnected.', tone: 'neutral', action: 'Done' },
};

export const STEP_COPY = {
  tab: 'Checking this tab…', consent: 'Saving your consent…', devices: 'Starting camera and microphone…',
  token: 'Getting permission to join…', connect: 'Connecting to the call…',
} as const;

export const fmtClock = (ms: number): string => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
