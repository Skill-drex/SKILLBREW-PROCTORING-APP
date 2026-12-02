# SkillBrew Proctor (desktop app)

One app for macOS, Windows and Linux. The candidate takes the test **in their own browser** (Chrome, Edge or Brave);
this app proctors it from the background. No extension and no separately installed agent.

| Part | Where |
|---|---|
| Status window, links, quitting, removal | `src/main/main.mjs` |
| Connection to the test page (127.0.0.1:8795) | `src/main/page-link.mjs` |
| The script the test page loads | `src/page/shim.js` + the engine's page scripts -> the website's `public/proctor-page.js` |
| The `chrome` API the engine runs on (the page is its "test tab") | `src/main/chrome-host.mjs` |
| Recording, lockdown, strikes, calibration (ported from `chrome-activity-extension/`) | `src/engine/` |
| System checks (processes, remote access, displays, closing other windows) | `../proctor-agent/ --embedded`, started by `src/main/agent-process.mjs` |

`public/proctor-page.js` is generated. **After a change to `src/page/shim.js` or the engine's page scripts, run
`npm run build:page`** and commit the result with the website.

Events keep the source name `chrome-ext`: to the servers it means "the lockdown client", so strikes, verdicts and
reports work unchanged. `SESSION_START` carries `client: "desktop-app"`.

## How the page and the app connect
1. The page makes a random secret (kept for its tab) and opens `skillbrew-proctor://open?origin=...&pair=<secret>`.
2. The app accepts only requests with that site's Origin, that secret, a loopback Host, and the id of the one connected
   page load. A duplicated tab has the secret but not the id, and is refused while the test page is open.
3. The page always keeps one request open, so a closed tab is noticed within seconds. A reload or an app restart
   connects again by itself. A page that does not respond for about 15 s counts as closed until it is back.
4. The client key, heartbeats and event queue stay in the app. The candidate is signed in only in the browser.

Port 8795 is not the old agent's 8791, which may still be running. From an https site, Chrome may ask the candidate to
allow connections to apps on this device.

## Two sites, one app
`src/main/config.json` lists skillbrew.ai and skillbrew.io. They are separate servers, and both can have an `enr-123`, so
the site of the test page fixes the sitting's server: its events (also ones left over after a restart), client key,
calibration, agent connection and final page stay with that site. Each server has its own send queue: one that is down
does not delay the other. The website's link names its site (`origin=`).

Redirects on the app's and the agent's own requests are errors, never "saved": a login page in front of the API would
otherwise swallow events and receive the sitting's key.

**skillbrew.io is behind Cloudflare Access.** The engine and the agent have no Access identity, so a lockdown cannot
start there until Access lets `/api/v1/cheating-detector/proctor/` through (those routes check the sitting's own token
and keys) or the app is given an identity of its own. That is a decision for whoever owns the Access policy.

## What works without an extension, and what does not
| Extension | Browser + app |
|---|---|
| Fullscreen | The test starts only in fullscreen (the page's, or the window's with F11). Leaving is one strike and the website covers the test until the candidate returns. The app cannot force it. A reload also leaves fullscreen: one strike |
| Focus strikes | Same. On macOS the agent also brings the browser back; not on Windows / Linux |
| New tabs, popups, windows, leaving the page | **macOS:** the agent reads the browser's tabs about every 0.5 s (AppleScript, needs the Automation permission). New tabs, popups and windows are closed, a switch to another tab is undone and a link out of the test is sent back; one action is one strike. It only acts on the exact running copy of the browser (process and path), never starts a browser, and does nothing when it cannot tell which of several copies has the test (`several_copies`). Two processes of the same copy cannot be told apart. **Windows / Linux:** tabs and links are **not** controlled; losing focus or fullscreen is a strike, a closed test page pauses the test, and other windows are closed every 2 s without a strike |
| Shortcuts | Those a page receives (copy, paste, print, save, F12...). **Not** those the browser keeps (new tab / window, close, quit) |
| Clipboard, right click, selection, drag and drop | Same rules, in the test page only, **not inside embedded frames**. They run in the page itself, so someone with DevTools can remove them |
| DevTools, side panels | Same size checks. Zoom is worked out from the page's shape. With F11 only a panel at the side is checked by this rule |
| List of open tabs, downloads, other extensions, incognito access | **Not available** |
| Calibration, gaze model, typing warm-up, second person | Same pages, served by the app, framed by the test page. Camera, microphone and screen belong to the browser; the app has no access to them |
| Heartbeat, offline queue, crash recovery, client key | Same engine; state in the app's data folder (readable by this user only) |
| Displays and mirroring | Electron (count), agent (mirroring; unknown on Wayland) |
| Closing other browsers | Agent: other windows and browsers, never the test window. **If the test window is not found, nothing is closed.** On Wayland the test window cannot be found, so the test cannot start there |
| Removing itself after the sitting | Automatic, see below |

A candidate can always leave: closing the app asks, records it and pauses the sitting. Opening it again resumes. While
the test page is gone the focus guard is off, so nobody is held in a browser without the test.

## End of the test: the app closes and removes itself
1. The server confirms the end (`ended` or `terminated_pending_review`). A crash, a lost connection or leaving the test
   never counts. `remove_tools_after_sitting: false` in the policy keeps the app.
2. The engine sends its last events; the removal is saved to disk.
3. The app waits for uploads: at least 30 s, then until none has run for 20 s and no event is left, 15 min at most. The
   browser sends the recording and tells the app how many uploads are running. **A browser that is closed too early loses
   what it has not sent.** Closing the app's window earlier only hides it.
4. It ends and is removed: macOS app + data folder; Windows through its silent uninstaller; AppImage + launcher entry +
   data folder. A `.deb` needs the administrator password (`pkexec`); if it is refused the app stays.

Interrupted (crash, power cut, refused password): finished the next time the app is opened, up to 3 tries in all, then
the candidate is asked to uninstall it. It cannot happen before the app is opened again. A fresh reinstall is recognised
and kept. A next test that starts during step 2 or 3 cancels it; that test's end starts it again. Otherwise every test
needs a new install, also after a terminated sitting that a proctor reinstates.
Not removed: the downloaded installer, and small system files such as macOS preferences and caches.

## Trust
- The page cannot reach Node, the agent's port or secret, or the client key. It is only as trusted as any web page: the
  app checks what it can itself, and nothing a page reports can switch proctoring off without the server's answer.
- A shipped build ignores the environment, refuses debugging and fake-camera switches, and has Electron's fuses set.
- None of this proves to the server that the app is genuine: someone who controls the computer can imitate any client.
  "App only" is enforced by the website, not by the server.

## Run and test
```
npm ci && node node_modules/electron/install.js
npm test             # unit tests, the extension's own tests on this engine, the real agent (read-only calls)
npm run build:page   # the website's public/proctor-page.js
npm start            # source checkout against the local stack
npm run package      # installers for this OS, into release/
```
`npm start` runs the real agent: **it closes your other browser windows, tabs and browsers** when a test starts or "Close
them for me" is pressed. On macOS that is every window of the browser app, whichever profile it belongs to: a separate
test profile does not protect your own windows.
Local addresses: `SB_APP_URL`, `SB_API_URL`, `SB_INGEST_URL` (defaults: 3001, 8000, 8787/ingest), or `SB_SITES` (a JSON
list like config.json's) for more than one site.

`../test-run-2026-12-01/README.md` is about the earlier version, where the test ran in the app's window.

## Release
1. Check both sites' addresses in `src/main/config.json`. Each site's website must use its own server and
   `NEXT_PUBLIC_PROCTOR_BACKEND=be`.
2. Deploy SkillBrew_BE to each site with **`PROCTOR_BACKEND=local`** (the default, `remote`, uses the lab server). The
   sign-in route `/api/v1/user/desktop-handoff/` is not needed any more. `PROCTOR_VISION_ENABLED` is off by default: keep
   `NEXT_PUBLIC_PROCTOR_LIVENESS_CHALLENGE` off too then, or every candidate fails the camera check. For skillbrew.io,
   decide on Cloudflare Access first (above).
3. Run the `build-proctor-app` workflow. Signing secrets (optional): `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`,
   `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`, `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`.
4. Test each installer on a real computer with a visible browser on the real https site: the click that enters
   fullscreen, Chrome's question about connecting to apps on this device, and closing other windows. Then publish the files under their built names.
5. Website (with a fresh `public/proctor-page.js`): `NEXT_PUBLIC_PROCTOR_DESKTOP_REQUIRED=true`, `NEXT_PUBLIC_PROCTOR_DESKTOP_DOWNLOAD_URL=<folder of the files>`.
   A sitting must finish in the client it started in: switch when no extension sitting is running.
   To go back: `..._DESKTOP_REQUIRED=false` with `..._EXTENSION_REQUIRED=true`.
