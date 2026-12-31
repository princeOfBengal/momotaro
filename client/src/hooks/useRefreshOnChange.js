import { useEffect, useRef } from 'react';
import { isOfflineNow } from '../api/client';
import { useAppActive } from './useAppActive';

const CHECK_MS = 15 * 1000;

/**
 * Keeps an open page in step with changes made elsewhere, e.g. chapters the
 * server's file watcher finds. Asks for a small version string right away, every
 * 15 s, and on returning to the foreground, and refreshes the page when it
 * differs from the version of the data on screen. The first check also catches
 * an outdated copy the service worker answered the page's own load with.
 *
 * A 4xx answer (signed out, series deleted, a server without the version route)
 * won't change by asking again, so checks stop until the page is brought back to
 * the foreground or `enabled` turns on again.
 *
 *   enabled    — data from the server is on screen (not the offline copy)
 *   version    — version of that data
 *   getVersion — resolves to { version }, the server's current one
 *   refresh    — refetches the data, bypassing caches
 */
export function useRefreshOnChange({ enabled, version, getVersion, refresh }) {
  const active = useAppActive();
  const latest = useRef({});
  useEffect(() => { latest.current = { version, getVersion, refresh }; });

  useEffect(() => {
    if (!active || !enabled) return undefined;
    let cancelled = false;
    let timer = null;
    const check = async () => {
      try {
        if (!isOfflineNow()) {
          const { version: current } = await latest.current.getVersion();
          if (!cancelled && current !== latest.current.version) await latest.current.refresh();
        }
      } catch (err) {
        if (err?.status >= 400 && err.status < 500) return;
        // Otherwise unreachable for now: try again.
      }
      if (!cancelled) timer = setTimeout(check, CHECK_MS);
    };
    check();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [active, enabled]);
}
