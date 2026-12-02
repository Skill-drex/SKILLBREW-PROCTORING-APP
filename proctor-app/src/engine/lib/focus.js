// Debounced "left Chrome" detection. Pure: callers pass `now` and apply the returned action.
// windows.onFocusChanged(WINDOW_ID_NONE) fires briefly between two Chrome windows on Windows/Linux, so a NONE
// is only confirmed (FOCUS_LEFT_CHROME, backdated to the NONE time) if no real window id arrives within debounceMs.

export const FOCUS_DEBOUNCE_MS = 400;
export const initialFocus = () => ({ pendingNoneAt: null, leftAt: null });

// action: null | {arm:true} | {cancel:true, record:{type,payload}} | {record:{type,payload}, durationMs?}
export function focusChanged(focus, { none, windowId, now }) {
  if (none) {
    if (focus.pendingNoneAt !== null || focus.leftAt !== null) return { focus, action: null };
    return { focus: { pendingNoneAt: now, leftAt: null }, action: { arm: true } };
  }
  if (focus.pendingNoneAt !== null) {
    return { focus: initialFocus(), action: { cancel: true, record: { type: "WINDOW_FOCUSED", payload: { window_id: windowId } } } };
  }
  if (focus.leftAt !== null) {
    const durationMs = now - focus.leftAt;
    return {
      focus: initialFocus(),
      action: { cancel: true, durationMs, record: { type: "FOCUS_RETURNED", payload: { window_id: windowId, duration_ms: durationMs } } },
    };
  }
  return { focus, action: { record: { type: "WINDOW_FOCUSED", payload: { window_id: windowId } } } };
}

// Call from the debounce timer (and from the heartbeat as a safety net if the timer was lost).
export function focusDebounceElapsed(focus, now, debounceMs = FOCUS_DEBOUNCE_MS) {
  if (focus.pendingNoneAt === null || now - focus.pendingNoneAt < debounceMs) return { focus, action: null };
  const t = focus.pendingNoneAt;
  return {
    focus: { pendingNoneAt: null, leftAt: t },
    action: { countLeft: true, t_wall: t, record: { type: "FOCUS_LEFT_CHROME", payload: { window_id: -1, note: "WINDOW_ID_NONE: focus left Chrome" } } },
  };
}
