/** Mirrors backend `SessionView` (docs/API.md). All times are epoch ms on the SERVER clock. */
export type SessionStatus = 'CREATED' | 'WAITING' | 'ACTIVE' | 'ENDING' | 'ENDED' | 'NO_SHOW' | 'FAILED' | 'CANCELLED';
export type EndReason = 'COMPLETED' | 'NO_SHOW' | 'USER_LEFT' | 'DISCONNECT_TIMEOUT' | 'RECORDING_FAILED' | 'SERVER_ERROR' | 'ADMIN';

export interface SessionView {
  id: string;
  status: SessionStatus;
  endReason: EndReason | null;
  serverTime: number;
  startsAt: number | null;
  endsAt: number | null;
  sessionLengthSec: number;
  noShowDeadlineAt: number;
  me: { connected: boolean; consented: boolean };
  partner: { connected: boolean };
}

export interface TokenResponse { token: string; url: string; expiresAt: number; leaveToken: string; session: SessionView }
export interface RecordingLink { id: string; kind: string; url: string; expiresInSec: number; durationMs: number | null; sizeBytes: number | null }

export const TERMINAL: ReadonlySet<SessionStatus> = new Set(['ENDED', 'NO_SHOW', 'FAILED', 'CANCELLED']);
export const isTerminal = (s: SessionStatus): boolean => TERMINAL.has(s);

// ---------------------------------------------------------------- errors shown to the user
/** Stable codes: used for analytics `error` events AND to pick the user-facing message. */
export type ErrorCode =
  | 'UNSUPPORTED_BROWSER' | 'IN_APP_BROWSER' | 'INSECURE_CONTEXT'
  | 'AUTH_MISSING' | 'AUTH_EXPIRED' | 'SESSION_FORBIDDEN' | 'SESSION_NOT_JOINABLE' | 'TOKEN_LIMIT'
  | 'NETWORK' | 'SERVER' | 'TOKEN_FAILED' | 'CONNECT_FAILED' | 'CONNECTION_LOST'
  | 'DUPLICATE_TAB' | 'DUPLICATE_DEVICE'
  | 'PERMISSION_DENIED' | 'PERMISSION_BLOCKED' | 'NO_MICROPHONE' | 'MICROPHONE_IN_USE'
  | 'UNKNOWN';

export interface UiError { code: ErrorCode; detail?: string; /** can the user press "Try again"? */ retryable: boolean }

// ---------------------------------------------------------------- media
export type MediaKind = 'microphone' | 'camera';
/** blocked = previously denied (browser will not ask again); dismissed = user closed the prompt (can ask again). */
export type MediaProblem = 'blocked' | 'denied' | 'dismissed' | 'not_found' | 'in_use' | 'unplugged' | 'unknown';
export interface MediaIssue { kind: MediaKind; problem: MediaProblem }
export type PermissionState = 'granted' | 'denied' | 'prompt' | 'unknown';

export interface DeviceInfo { deviceId: string; label: string; kind: 'audioinput' | 'videoinput' | 'audiooutput' }

export type Quality = 'excellent' | 'good' | 'poor' | 'lost' | 'unknown';

// ---------------------------------------------------------------- outcome (end screen)
export type Outcome =
  | 'completed' | 'no_show' | 'left_by_me' | 'partner_left'
  | 'connection_lost' | 'partner_connection_lost' | 'recording_failed' | 'cancelled' | 'failed'
  /** Local safety net fired and the server never confirmed (network down at the very end). */
  | 'unconfirmed';
