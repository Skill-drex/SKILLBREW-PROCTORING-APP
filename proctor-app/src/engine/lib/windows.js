// onBoundsChanged does not fire on minimize/restore, so states are compared on every heartbeat.
// known: Map(windowId -> {state}). Returns changes for known windows and the ids not seen before.
export function diffWindowStates(known, windows) {
  const changes = [];
  const unseen = [];
  for (const w of windows) {
    const prev = known.get(w.id);
    if (!prev) unseen.push(w);
    else if (prev.state !== w.state) changes.push({ window: w, previous_state: prev.state });
  }
  return { changes, unseen };
}
