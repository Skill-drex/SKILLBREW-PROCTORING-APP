"""Tabs and windows of the test browser, for the desktop app's lockdown (macOS; Chromium browsers).

The app has no browser extension. It reads the tabs here, applies the extension's rules and strikes, and asks for what
the extension would do: close a tab or window, bring the test tab forward, send it back to the test. Windows and Linux
offer no such interface to tabs: there this answers "unsupported" and only windows are closed (browser_hygiene).

Nothing is closed unless the test tab is found first, in the same script run; it and its window can never be the target.
"""
from __future__ import annotations

import probes
from focus_guard import SWEEP_BROWSERS, script_target

SEP = "\x1f"
TIMEOUT_S = 5
ACTIONS = ("close_tab", "close_window", "activate", "goto")

# One line per window: W, id, mode, id of its active tab. Then one per tab: T, id, 1 for the test tab, address.
# The test tab is the one whose title carries the marker. Titles of other tabs never leave the script.
# By id, never "repeat with w in windows": that goes by position, and a window opened meanwhile pushes another one, the
# test's for example, out of the list. Lists that do not fit together were read while something changed: "changed".
LIST_SCRIPT = """
on run argv
  set marker to item 1 of argv
  set sep to character id 31
  if not (application "%(app)s" is running) then return "none"
  set out to ""
  tell application "%(app)s"
    set windowIds to id of every window
    repeat with wid in windowIds
      set wid to contents of wid
      set tabIds to id of every tab of window id wid
      set tabUrls to URL of every tab of window id wid
      set tabTitles to title of every tab of window id wid
      set n to count of tabIds
      if (count of tabUrls) is not n or (count of tabTitles) is not n then return "changed"
      if (id of every tab of window id wid) is not tabIds then return "changed"
      -- Chrome's own small windows (the "is sharing your screen" bar) have no tabs and no mode: skipped, or the
      -- whole list failed while the candidate shared their screen.
      if n > 0 then
        set winMode to "unknown"
        try
          set winMode to (mode of window id wid) as text
        end try
        set out to out & "W" & sep & wid & sep & winMode & sep & (id of active tab of window id wid) & linefeed
      end if
      repeat with i from 1 to n
        set isTest to "0"
        if item i of tabTitles contains marker then set isTest to "1"
        set out to out & "T" & sep & (item i of tabIds) & sep & isTest & sep & (item i of tabUrls) & linefeed
      end repeat
    end repeat
    if (count of (id of every window)) is not (count of windowIds) then return "changed"
  end tell
  return out
end run
"""

# A tab is reached by its position in its window (by id), and that position is checked right before it is used:
# "tab id x" does nothing in Chromium, which keeps tab ids as text. Moved meanwhile: "changed", and it is tried again.
ACT_TRIES = 3
ACT_SCRIPT = """
on run argv
  set verb to item 1 of argv
  set keepTab to item 2 of argv
  set targetId to item 3 of argv
  set address to item 4 of argv
  if not (application "%(app)s" is running) then return "none"
  tell application "%(app)s"
    set keepWindow to missing value
    set keepIndex to 0
    set windowIds to id of every window
    repeat with wid in windowIds
      set wid to contents of wid
      set tabIds to id of every tab of window id wid
      repeat with i from 1 to count of tabIds
        if ((item i of tabIds) as text) is keepTab then
          set keepWindow to wid
          set keepIndex to i
        end if
      end repeat
    end repeat
    if keepWindow is missing value then return "nokeep"
    if verb is "close_tab" then
      if targetId is keepTab then return "keep"
      repeat with wid in windowIds
        set wid to contents of wid
        set tabIds to id of every tab of window id wid
        repeat with i from 1 to count of tabIds
          if ((item i of tabIds) as text) is targetId then
            if ((id of tab i of window id wid) as text) is not targetId then return "changed"
            close tab i of window id wid
            return "done"
          end if
        end repeat
      end repeat
    else if verb is "close_window" then
      if targetId is (keepWindow as text) then return "keep"
      repeat with wid in windowIds
        set wid to contents of wid
        if (wid as text) is targetId then
          close window id wid
          return "done"
        end if
      end repeat
    else if verb is "activate" then
      if ((id of tab keepIndex of window id keepWindow) as text) is not keepTab then return "changed"
      set active tab index of window id keepWindow to keepIndex
      set index of window id keepWindow to 1
      return "done"
    else if verb is "goto" then
      if ((id of tab keepIndex of window id keepWindow) as text) is not keepTab then return "changed"
      set URL of tab keepIndex of window id keepWindow to address
      return "done"
    end if
  end tell
  return "gone"
end run
"""


def _run(script: str, app: str, path: str | None, *args: str) -> tuple[str | None, str | None]:
    """-> (output, error). The app's name is one of a fixed set, its path is checked; everything else goes in as data."""
    if probes.SYSTEM != "Darwin" or app not in SWEEP_BROWSERS:
        return None, "unsupported"
    target, err = script_target(app, path)
    if err:
        return None, err
    out, err = probes.run(["osascript", "-e", script % {"app": target}, *args], timeout=TIMEOUT_S)
    if err:
        # -1719 / -1728: a window or tab that was there a moment ago is gone.
        return None, "not_authorized" if "-1743" in err else "changed" if "-1719" in err or "-1728" in err else err[:120]
    out = out.strip("\r\n")
    return (None, "not_running") if out == "none" else (out, None)


def list_tabs(app: str, marker: str, path: str | None = None) -> dict:
    """{ok, windows: [{id, incognito, active, tabs: [{id, test, url}]}]}. Output that cannot be read is an error: taken
    as "no tabs", it would look like everything had been closed."""
    out, err = _run(LIST_SCRIPT, app, path, marker)
    if out == "changed":
        err = out
    if err:
        return {"ok": False, "error": err}
    windows: list[dict] = []
    try:
        for line in (out or "").replace("\r", "\n").split("\n"):
            if not line:
                continue
            kind, first, second, third = line.split(SEP, 3)
            if kind == "W":
                windows.append({"id": int(first), "incognito": second == "incognito", "active": int(third), "tabs": []})
            elif kind == "T":
                windows[-1]["tabs"].append({"id": int(first), "test": second == "1", "url": third[:2048]})
            else:
                raise ValueError(kind)
    except (ValueError, IndexError):
        windows = []
    return {"ok": True, "windows": windows} if windows else {"ok": False, "error": "bad output"}


def _is_id(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def act(app: str, origin: str, body: dict, path: str | None = None) -> dict:
    """{action, keep, target?, url?}: `keep` is the test tab, `target` the tab or window to close."""
    action, keep, target, url = body.get("action"), body.get("keep"), body.get("target"), body.get("url")
    if action not in ACTIONS or not _is_id(keep):
        return {"ok": False, "error": "bad request"}
    if action in ("close_tab", "close_window") and (not _is_id(target) or (action == "close_tab" and target == keep)):
        return {"ok": False, "error": "bad request"}
    if action == "goto" and not (isinstance(url, str) and url.startswith(f"{origin}/") and url.isprintable() and len(url) <= 2048):
        return {"ok": False, "error": "bad request"}
    for _ in range(ACT_TRIES):
        out, err = _run(ACT_SCRIPT, app, path, action, str(keep), str(target or 0), url if action == "goto" else "")
        if "changed" not in (out, err):
            break
    if err:
        return {"ok": False, "error": err}
    return {"ok": True} if out == "done" else {"ok": False, "error": out or "bad output"}
