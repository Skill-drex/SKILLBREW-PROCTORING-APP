// Focus: Alt/Cmd-Tab, Spotlight, Mission Control, the Dock cannot be blocked from a browser. The test window is
// pulled back (with backoff, a bounded number of times) and staying away longer than FOCUS_GRACE_MS is one strike.
// A file picker or permission prompt the test page itself opened is exempt for a bounded time (DIALOG_* constants).
import { DIALOG_ARM_MS, DIALOG_KINDS, DIALOG_MAX_MS, FINAL, FOCUS_GRACE_MS, LOCKDOWN_EVENT, MAX_DIALOG_EXEMPTIONS, MAX_REFOCUS_ATTEMPTS, refocusDelayMs } from "./constants.js";

export function createFocus(ctx) {
  const { chrome, timers } = ctx;
  let graceTimer = null;
  let refocusTimer = null;
  let dialogTimer = null;

  // Exempt: focus left while the dialog was armed and the exemption has not run out.
  const dialogActive = () => Number.isFinite(ctx.ls.dialog?.until) && ctx.now() < ctx.ls.dialog.until;
  const dialogArmed = () => !!ctx.ls.dialog && ctx.ls.dialog.until == null && ctx.now() < ctx.ls.dialog.armed_until;
  const pullEnabled = () => ctx.ls.policy?.refocus_on_blur !== false;

  function stop() {
    for (const t of [graceTimer, refocusTimer, dialogTimer]) timers.clear(t);
    graceTimer = refocusTimer = dialogTimer = null;
  }

  // Alt/Cmd-Tab: windowId becomes WINDOW_ID_NONE. After the grace period it is one strike (none while exempt).
  async function checkFocusGrace() {
    const ls = ctx.ls;
    if (!ls.active || ls.focus_lost_at == null || ls.focus_struck || dialogActive()) return;
    // An exemption that ran out without its timer (worker restarted meanwhile) counts as away only from its end.
    const awayMs = ctx.now() - Math.max(ls.focus_lost_at, ls.dialog?.until ?? -Infinity);
    if (awayMs < FOCUS_GRACE_MS) return;
    ls.focus_struck = true;
    await ctx.relayState.persist();
    await ctx.record(LOCKDOWN_EVENT.focusLost, { flagged: true, grace_ms: FOCUS_GRACE_MS, away_ms: awayMs });
  }

  function schedulePull(ms) {
    timers.clear(refocusTimer);
    refocusTimer = timers.set(() => pullBack().catch(() => {}), ms);
  }

  // Takes focus back, then again after a growing delay (refocusDelayMs) until the window has focus or
  // MAX_REFOCUS_ATTEMPTS is reached. A window that is not fullscreen is restored too, logged once per exit episode.
  async function pullBack() {
    refocusTimer = null;
    const ls = ctx.ls;
    if (!ls.active || ls.focus_lost_at == null || !pullEnabled() || FINAL.includes(ls.server_state) || dialogActive()) return;
    if ((ls.refocus_attempts ?? 0) >= MAX_REFOCUS_ATTEMPTS) return;
    ls.refocus_attempts = (ls.refocus_attempts ?? 0) + 1;
    // A minimized window fires no bounds event and focusing it does not restore it, so check its state here.
    const w = await chrome.windows.get(ls.window_id).catch(() => null);
    if (w && (w.state !== "fullscreen" || (await ctx.windows.isSplitScreen(w)))) await ctx.windows.onBoundsChanged(w, { polled: true });
    await chrome.windows.update(ls.window_id, { focused: true }).catch(() => {});
    if (ls.test_tab_id != null) await chrome.tabs.update(ls.test_tab_id, { active: true }).catch(() => {});
    if (ls.refocus_attempts < MAX_REFOCUS_ATTEMPTS) schedulePull(refocusDelayMs(ls.refocus_attempts));
  }

  // Starts (or restarts) the away clock's consequences: pull-back and the grace strike.
  function armAway() {
    const ls = ctx.ls;
    if (pullEnabled()) schedulePull(0);
    timers.clear(graceTimer);
    const remaining = Math.max(0, FOCUS_GRACE_MS - (ctx.now() - ls.focus_lost_at));
    graceTimer = timers.set(() => checkFocusGrace().catch(() => {}), remaining);
  }

  // The exemption ran out (or the dialog closed) while still away: away counts from now, the normal rule applies.
  async function endDialog() {
    dialogTimer = null;
    const ls = ctx.ls;
    if (!ls.dialog) return;
    ls.dialog = null;
    if (!ls.active || ls.focus_lost_at == null) return ctx.relayState.persist();
    ls.focus_lost_at = ctx.now();
    ls.refocus_attempts = 0;
    await ctx.relayState.persist();
    armAway();
  }

  // content.js: the test page opened a file picker (a click on a file input with user activation) or a camera / microphone
  // permission prompt (getUserMedia while a permission is "prompt"), or that dialog closed again.
  async function onDialogSignal(kind, data) {
    const ls = ctx.ls;
    if (kind === "dialog_closed") {
      if (ls.dialog) await endDialog();
      return { ok: true };
    }
    if (!DIALOG_KINDS.includes(data?.dialog)) return { ok: false };
    if (dialogActive() || dialogArmed() || ls.focus_lost_at != null) return { ok: true };
    ls.dialog = { kind: data.dialog, armed_until: ctx.now() + DIALOG_ARM_MS, until: null };
    return { ok: true };
  }

  // Focus left while a dialog was armed: that time away is exempt (bounded, counted, logged).
  async function beginDialogExemption() {
    const ls = ctx.ls;
    if ((ls.dialog_exemptions ?? 0) >= MAX_DIALOG_EXEMPTIONS) {
      ls.dialog = null;
      return false;
    }
    ls.dialog_exemptions = (ls.dialog_exemptions ?? 0) + 1;
    ls.dialog.until = ctx.now() + DIALOG_MAX_MS;
    const { kind } = ls.dialog; // a dialog_closed may clear ls.dialog while this awaits
    timers.clear(dialogTimer);
    dialogTimer = timers.set(() => endDialog().catch(() => {}), DIALOG_MAX_MS);
    await ctx.relayState.persist();
    await ctx.record(LOCKDOWN_EVENT.focusDialogExempt, { dialog: kind, count: ls.dialog_exemptions, max_ms: DIALOG_MAX_MS });
    return true;
  }

  async function onFocusChanged(windowId) {
    const ls = ctx.ls;
    if (!ls.active) return;
    timers.clear(graceTimer);
    graceTimer = null;
    timers.clear(refocusTimer);
    refocusTimer = null;
    // Only the test window counts as "back". Another Chrome window (one left open before the test, e.g. with
    // ChatGPT or Gemini) is away just like another app: Chrome stays the front app, so the desktop agent's
    // app-level guard cannot see it, and this is the only place that can pull the test window back.
    const back = windowId !== chrome.windows.WINDOW_ID_NONE && (ls.window_id == null || windowId === ls.window_id);
    if (back) {
      const hadDialog = Number.isFinite(ls.dialog?.until);
      timers.clear(dialogTimer);
      dialogTimer = null;
      if (hadDialog) ls.dialog = null;
      if (ls.focus_lost_at != null) {
        if (ls.refocus_attempts) {
          await ctx.record(LOCKDOWN_EVENT.focusPulledBack, { away_ms: ctx.now() - ls.focus_lost_at, attempts: ls.refocus_attempts });
        }
        ls.focus_lost_at = null;
        ls.focus_struck = false;
        ls.refocus_attempts = 0;
        await ctx.relayState.persist();
      } else if (hadDialog) await ctx.relayState.persist();
      return;
    }
    const leaving = ls.focus_lost_at == null;
    if (leaving) {
      ls.focus_lost_at = ctx.now();
      ls.focus_struck = false;
      ls.refocus_attempts = 0;
      await ctx.relayState.persist();
    }
    // The page's own file picker / permission prompt has focus: no pull-back, no strike until it closes or runs out.
    if (dialogActive()) return;
    if (leaving && dialogArmed() && (await beginDialogExemption())) return;
    armAway();
  }

  return { checkFocusGrace, pullBack, onFocusChanged, onDialogSignal, stop };
}
