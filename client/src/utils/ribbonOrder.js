// Reconcile a saved Home ribbon order with the ribbons that exist today. Unknown
// ids are dropped. A ribbon added since the order was saved is placed after the
// ribbon that precedes it by default, rather than at the bottom of the page.
export function reconcileRibbonOrder(value, defaultIds) {
  const out = [];
  for (const entry of value || []) {
    if (defaultIds.includes(entry.id) && !out.some(e => e.id === entry.id)) {
      out.push({ id: entry.id, visible: entry.visible !== false });
    }
  }
  defaultIds.forEach((id, i) => {
    if (out.some(e => e.id === id)) return;
    const after = i === 0 ? -1 : out.findIndex(e => e.id === defaultIds[i - 1]);
    out.splice(after + 1, 0, { id, visible: true });
  });
  return out;
}
