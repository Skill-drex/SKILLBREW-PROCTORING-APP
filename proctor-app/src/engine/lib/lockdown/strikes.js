// Strike accounting: which of several events caused by ONE user action is the one that counts. The server owns the
// strike policy; the extension only marks the duplicates `no_strike`.
import { FS_EXIT_DEDUP_MS, WINDOW_TAB_DEDUP_MS } from "./constants.js";

export function createStrikes(ctx) {
  let lastBlockStrikeAt = null; // last tab_blocked / window_blocked that counted
  let lastFsStrikeAt = null; // last fullscreen exit (window or page) that counted

  const within = (t0, ms) => t0 != null && ctx.now() - t0 < ms;

  return {
    within,
    // True when this fullscreen exit is part of an action that already cost a strike: another fullscreen exit within
    // FS_EXIT_DEDUP_MS (F11 ends window and element fullscreen together) or a tab/window block within
    // WINDOW_TAB_DEDUP_MS (opening a tab drops fullscreen). The duplicate is logged but not a strike.
    isDuplicateFullscreenExit() {
      const t = ctx.now();
      const dup = within(ctx.ls.last_fs_exit_at, FS_EXIT_DEDUP_MS) || within(lastBlockStrikeAt, WINDOW_TAB_DEDUP_MS);
      ctx.ls.last_fs_exit_at = t;
      if (!dup) lastFsStrikeAt = t;
      return dup;
    },
    // One user action is one strike: a new window arrives with a first tab (Chrome may report either first) and
    // opening either can drop fullscreen, so whichever event is seen second is logged with no_strike.
    // Synchronous on purpose: callers decide before their first await, so two events of one action cannot both count.
    blockNoStrike(alreadyReported) {
      const noStrike = alreadyReported || within(lastFsStrikeAt, WINDOW_TAB_DEDUP_MS);
      if (!noStrike) lastBlockStrikeAt = ctx.now();
      return noStrike;
    },
    // A tab brought forward right after a blocked tab / window was activated by that block itself.
    recentBlock: () => within(lastBlockStrikeAt, WINDOW_TAB_DEDUP_MS),
  };
}
