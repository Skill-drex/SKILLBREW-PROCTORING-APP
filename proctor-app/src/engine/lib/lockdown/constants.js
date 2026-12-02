// Lockdown constants, event names and the persisted state shape (re-exported by lib/lockdown.js).

export const FOCUS_GRACE_MS = 3000;
// While the test window is out of focus it is pulled back (policy refocus_on_blur): first at once, then after
// REFOCUS_MS, doubling up to REFOCUS_MAX_MS, at most MAX_REFOCUS_ATTEMPTS times per time away. Pulling at a fixed 4 Hz
// forever stole focus from OS file pickers and permission prompts; the 3 s strike rule applies either way.
export const REFOCUS_MS = 250;
export const REFOCUS_MAX_MS = 4000;
export const MAX_REFOCUS_ATTEMPTS = 10;
export const refocusDelayMs = (attempts) => (attempts <= 0 ? 0 : Math.min(REFOCUS_MAX_MS, REFOCUS_MS * 2 ** (attempts - 1)));
// A file picker or camera / microphone permission prompt the test page opened (signalled by content.js) is not
// "away": when focus leaves within DIALOG_ARM_MS of the signal there is no pull-back and no focus strike for up to
// DIALOG_MAX_MS, at most MAX_DIALOG_EXEMPTIONS per lockdown. Each exemption is logged; once it runs out, the dialog
// closes or focus returns, the normal rule applies again.
export const DIALOG_ARM_MS = 3000;
export const DIALOG_MAX_MS = 60000;
export const MAX_DIALOG_EXEMPTIONS = 10;
export const DIALOG_KINDS = ["file", "media"];
// A "fullscreen" window smaller than this share of its display is sharing the screen (Split View / tiling).
export const SPLIT_FRACTION = 0.9;
export const LOCKDOWN_EVENT = {
  start: "lockdown_start",
  end: "lockdown_end",
  fullscreenExit: "fullscreen_exit",
  tabBlocked: "tab_blocked",
  windowBlocked: "window_blocked",
  navBlocked: "nav_blocked",
  focusLost: "focus_lost",
  focusPulledBack: "focus_pulled_back",
  focusDialogExempt: "focus_dialog_exempt",
  multiDisplay: "multi_display",
  testTabClosed: "test_tab_closed",
  shortcutBlocked: "shortcut_blocked",
  devtoolsOpen: "devtools_open",
  pageFullscreenExit: "page_fullscreen_exit",
  extensionFlagged: "extension_flagged",
  keyboardLock: "keyboard_lock_status",
  tabSwitch: "tab_switch",
  panelOpen: "panel_open",
  siteAccessRemoved: "site_access_removed",
  guardMissing: "guard_missing",
  preLockdownClosed: "pre_lockdown_closed",
  testTabAdopted: "test_tab_adopted",
};
// DevTools, a side panel (Gemini in Chrome, reading list, an extension's panel) or Lens takes at least this many CSS
// pixels from a fullscreen page. Measured against the window with the page zoom applied, so zoom alone never trips it.
export const PANEL_MIN_PX = 120;
// Consecutive heartbeats a condition must hold before it is a strike (a resize in progress is not a panel).
export const CONFIRM_BEATS = 2;
// After the test tab is adopted again (crash restore, Cmd+Shift+T) the restore burst of tabs is closed without strikes.
export const ADOPT_GRACE_MS = 5000;
export const WINDOW_TAB_DEDUP_MS = 1000; // a new tab/window and the fullscreen exit or first tab it causes are one user action: one strike
export const FS_EXIT_DEDUP_MS = 2500; // one user action (F11, long Esc) can end window and element fullscreen: one strike
export const MAX_REVERT_ATTEMPTS = 5;
export const POST_TIMEOUT_MS = 8000; // a hung connection must not stack up heartbeats
export const MAX_SHORTCUT_EVENTS = 500; // per lockdown; the counter keeps counting after the log stops
export const SIGNAL_SOURCES = ["key", "mouse", "clipboard", "input", "drag"];
export const DEVTOOLS_VIA = ["size", "debugger"];
export const FINAL = ["terminated_pending_review", "ended"];
// The server answering 4xx to a heartbeat means it will never accept this lockdown (bad token, bound to another client,
// unknown sitting): after this many in a row the extension unlocks instead of closing every new window forever.
// Network errors and 5xx are transient and keep the lockdown. Unlocking is safe: without heartbeats the server
// suspends the sitting and refuses answer saves.
export const HB_REJECT_LIMIT = 3;
export const isRejection = (status) => status >= 400 && status < 500 && status !== 408 && status !== 429;
// A stored lockdown older than this (browser left closed mid-test, reboot) is dropped at startup.
export const MAX_LOCKDOWN_AGE_MS = 8 * 60 * 60 * 1000;

export const freshLockdown = () => ({
  active: false,
  session_id: null,
  token: null,
  base: null,
  allowed_origin: null,
  test_tab_id: null,
  window_id: null,
  test_url: null,
  prev_window_state: "normal",
  server_state: null,
  action: "none",
  strikes: 0,
  message: "",
  notice: "",
  focus_lost_at: null,
  focus_struck: false,
  refocus_attempts: 0,
  dialog: null, // { kind, armed_until, until } while a page-opened file picker / permission prompt is exempt
  dialog_exemptions: 0,
  fs_exit_open: false, // a fullscreen exit was recorded and fullscreen has not been seen again since
  hb_failures: 0,
  hb_rejections: 0,
  started_at: null,
  policy: null,
  shortcut_count: 0,
  last_fs_exit_at: null,
  client_key: null,
  panel_beats: 0,
  panel_struck: false,
  guard_misses: 0,
  guard_struck: false,
  access_struck: false,
  adopted_at: null,
});
