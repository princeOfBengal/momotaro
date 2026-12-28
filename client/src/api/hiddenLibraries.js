// Libraries the signed-in account can't access ("Require Elevated Access" on
// the server), as last reported by the server. Kept on the device because it
// has to be known offline: downloads are shared by every account that uses the
// device, so each account's view of them is filtered by this list.

const KEY = 'momotaro_hidden_libraries';

export function getHiddenLibraries() {
  try {
    const ids = JSON.parse(localStorage.getItem(KEY));
    return Array.isArray(ids) ? ids : [];
  } catch { return []; }
}

// Returns true when the list differs from the stored one. Anything but an array
// (a server without the feature) is ignored.
export function setHiddenLibraries(ids) {
  if (!Array.isArray(ids)) return false;
  const next = JSON.stringify(ids);
  if (next === JSON.stringify(getHiddenLibraries())) return false;
  try { localStorage.setItem(KEY, next); } catch { return false; }
  return true;
}

export function clearHiddenLibraries() {
  try { localStorage.removeItem(KEY); } catch { /* storage disabled */ }
}

// `row` is anything that carries the series' `library_id`.
export function isHiddenSeries(row) {
  return row?.library_id != null && getHiddenLibraries().includes(Number(row.library_id));
}
