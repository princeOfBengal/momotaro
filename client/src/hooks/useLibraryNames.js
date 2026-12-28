import { useMemo } from 'react';

// id → name lookup behind the library label on manga cards. Returns null when
// there are fewer than two libraries: every card would carry the same label,
// and the sidebar doesn't offer "All Libraries" in that case either.
export function useLibraryNames(libraries) {
  return useMemo(
    () => (libraries.length > 1 ? new Map(libraries.map(l => [l.id, l.name])) : null),
    [libraries],
  );
}
