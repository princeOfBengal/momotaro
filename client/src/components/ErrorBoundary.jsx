import React from 'react';
import { isChunkLoadError } from '../utils/recovery';

const LAST_RELOAD_KEY = 'momotaro_chunk_reload_at';
const RELOAD_COOLDOWN_MS = 60 * 1000;

// Records an automatic reload and returns whether it may go ahead. Without the
// cooldown a chunk that is really missing would reload the app in a loop.
function claimAutoReload() {
  try {
    const last = Number(sessionStorage.getItem(LAST_RELOAD_KEY)) || 0;
    if (Date.now() - last < RELOAD_COOLDOWN_MS) return false;
    sessionStorage.setItem(LAST_RELOAD_KEY, String(Date.now()));
    return true;
  } catch {
    return false;
  }
}

/**
 * Last line of defence around the whole app. When a render throws and nothing
 * catches it, React unmounts everything and leaves a blank screen that only a
 * restart clears. This shows a Reload button instead, and also reloads when the
 * user leaves the app and comes back.
 *
 * A chunk that fails to load gets one immediate reload. An app left open across
 * a server update asks for file names that no longer exist, and React.lazy
 * remembers the failure, so only a fresh page can recover.
 */
export default class ErrorBoundary extends React.Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('[App] Render failed:', error, info?.componentStack);
    if (isChunkLoadError(error) && claimAutoReload()) {
      window.location.reload();
      return;
    }
    document.addEventListener('visibilitychange', this.handleVisibility);
  }

  componentWillUnmount() {
    document.removeEventListener('visibilitychange', this.handleVisibility);
  }

  handleVisibility = () => {
    if (document.visibilityState === 'visible') window.location.reload();
  };

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="error-message" role="alert">
        <h2>Something went wrong</h2>
        <p>Momotaro hit an unexpected error. Reloading usually fixes it.</p>
        <button
          className="btn btn-primary"
          style={{ marginTop: 16 }}
          onClick={() => window.location.reload()}
        >
          Reload
        </button>
      </div>
    );
  }
}
