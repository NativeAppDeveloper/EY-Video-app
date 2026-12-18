import type { Outcome, SessionView } from './types';

export interface OutcomeFlags {
  /** I pressed Leave (or my tab closed). */
  iLeft: boolean;
  /** My own connection dropped at some point (LiveKit reconnecting/disconnected). */
  iLostConnection: boolean;
}

/**
 * The backend stores ONE end reason per session, not who caused it. We combine it with what this client knows:
 *   USER_LEFT          -> me if I pressed Leave, otherwise the partner
 *   DISCONNECT_TIMEOUT -> me if my connection dropped during the call, otherwise the partner
 * Best-effort wording: the user-facing text stays neutral enough for the rare case where both happened.
 */
export function outcomeFromView(v: Pick<SessionView, 'status' | 'endReason'>, f: OutcomeFlags): Outcome {
  switch (v.status) {
    case 'NO_SHOW': return 'no_show';
    case 'FAILED': return 'failed';
    case 'CANCELLED':
      if (f.iLeft) return 'left_by_me';
      return v.endReason === 'USER_LEFT' ? 'partner_left' : 'cancelled';
    case 'ENDED':
    case 'ENDING':
      switch (v.endReason) {
        case 'COMPLETED': return 'completed';
        case 'USER_LEFT': return f.iLeft ? 'left_by_me' : 'partner_left';
        case 'DISCONNECT_TIMEOUT': return f.iLostConnection ? 'connection_lost' : 'partner_connection_lost';
        case 'RECORDING_FAILED': return 'recording_failed';
        case 'NO_SHOW': return 'no_show';
        default: return 'failed';
      }
    default: return 'failed'; // not terminal: caller bug, fail safe
  }
}
