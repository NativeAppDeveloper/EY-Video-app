import { useEffect, useState, useSyncExternalStore } from 'react';
import type { CallController, CallState } from '../lib/callController';

export function useCallState(c: CallController): CallState {
  return useSyncExternalStore(c.subscribe, c.getState, c.getState);
}

/**
 * Re-render every `ms` and when the tab becomes visible. The VALUES shown are always derived from the server-offset clock,
 * so a throttled interval in a background tab only delays repainting; it can never make the countdown wrong.
 */
export function useTicker(ms = 200): void {
  const [, bump] = useState(0);
  useEffect(() => {
    const id = setInterval(() => bump((x) => x + 1), ms);
    const onVis = (): void => bump((x) => x + 1);
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVis); };
  }, [ms]);
}
