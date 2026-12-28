import { useEffect, useRef } from 'react';
import { useConnectivity } from '../context/ConnectivityContext';
import { useAppActive } from './useAppActive';
import { retryDelay } from '../utils/recovery';

/**
 * Reloads a page's data by itself once that can help, so a page that failed to
 * load doesn't stay broken until the app is restarted.
 *
 * This matters most when the app is reopened: the OS has often discarded the
 * page and the network is still waking up, so the first fetch fails. Pages only
 * fetch on mount, so nothing would try again.
 *
 *   reload      — starts a fresh load; may change identity between renders
 *   loading     — a load is in flight
 *   failed      — the last load failed in a way a retry can fix
 *                 (see isTransientError)
 *   offlineData — the page is showing the offline copy, which is worth
 *                 replacing once the server is reachable
 *
 * Retries back off, stop while the app is in the background, and start over
 * when it returns to the foreground or connectivity changes. While offline
 * there is a single attempt, which reads the offline copy.
 */
export function useAutoRecover({ reload, loading, failed, offlineData = false }) {
  const { online } = useConnectivity();
  const active = useAppActive();
  const attemptRef = useRef(0);
  const reloadRef = useRef(reload);
  useEffect(() => { reloadRef.current = reload; });

  // Declared before the scheduling effect so a transition resets the backoff
  // before the next delay is picked.
  useEffect(() => { attemptRef.current = 0; }, [online, active]);

  const needsReload = failed || (offlineData && online);
  useEffect(() => {
    if (loading) return undefined;
    if (!needsReload) {
      attemptRef.current = 0;
      return undefined;
    }
    if (!active) return undefined;
    if (!online && attemptRef.current > 0) return undefined;
    const timer = setTimeout(() => {
      attemptRef.current++;
      reloadRef.current();
    }, retryDelay(attemptRef.current));
    return () => clearTimeout(timer);
  }, [needsReload, loading, online, active]);
}
