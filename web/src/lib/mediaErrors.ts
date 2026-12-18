import type { MediaKind, MediaProblem, PermissionState } from './types';

/** Turn a getUserMedia DOMException into something we can explain to a person. */
export function classifyMediaError(err: unknown, permission: PermissionState = 'unknown'): MediaProblem {
  const e = err as { name?: string; message?: string } | null;
  const name = e?.name ?? '';
  const msg = e?.message ?? '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      // Chrome: closing the prompt => "Permission dismissed" (can ask again). Denied/blocked => browser will not ask again.
      if (/dismiss/i.test(msg)) return 'dismissed';
      return permission === 'denied' ? 'blocked' : 'denied';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError': // saved deviceId no longer exists
      return 'not_found';
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return 'in_use'; // another app (Zoom, Teams, camera app) holds the device, or a hardware error
    default:
      return 'unknown';
  }
}

export const isPermissionProblem = (p: MediaProblem): boolean => p === 'blocked' || p === 'denied' || p === 'dismissed';

/** Which kinds failed? getUserMedia reports one error for the whole request, so callers probe audio and video separately. */
export function otherKind(k: MediaKind): MediaKind { return k === 'camera' ? 'microphone' : 'camera'; }
