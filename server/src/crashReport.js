const cbzCache = require('./scanner/cbzCache');

// Log what the server was working on when it crashes. Node's own stack trace
// says where the code failed, but not which archive it was reading.
//
// This uses the *monitor* event on purpose: it only observes, so Node still
// prints the stack trace and exits, and Docker restarts the container. Carrying
// on after an uncaught error would leave the server in an unknown state.
// Unhandled promise rejections arrive here too.
function install() {
  process.on('uncaughtExceptionMonitor', (err, origin) => {
    try {
      const active = cbzCache.activeExtractions();
      const what = active.length === 0
        ? 'No chapters were being extracted.'
        : `Chapters being extracted: ${active.map(a => `${a.label}, ${a.extracted}/${a.total} pages done`).join('; ')}`;
      console.error(`[Crash] ${origin}: ${err?.message ?? err}. ${what}`);
    } catch { /* never hide the original error */ }
  });
}

module.exports = { install };
