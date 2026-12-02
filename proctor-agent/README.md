# proctor-agent: native desktop proctor (prototype)

A browser cannot see other applications, input drivers or the network. This agent can. Python 3.9+ standard
library only, macOS / Windows / Linux.

```bash
python3 proctor-agent/agent.py                    # http://127.0.0.1:8791, posts to http://127.0.0.1:8787/ingest
python3 proctor-agent/agent.py --once             # print one scan as JSON (what it sees on this machine)
cd proctor-agent && uv run --with pytest python -m pytest
cd proctor-agent && uv run --with pyinstaller python packaging/build.py   # release asset for this OS (see Packaging)
```

Packaged build CLI (`SkillBrewProctor`): no arguments, opened from outside its install directory: install for this
user, start the installed copy, show "SkillBrew Proctor is installed and running - you can return to your test". Opened
from inside the install directory (the login item does this): run the agent. `--install` (install / upgrade in place
and start, no dialog), `--uninstall`, `--status` (JSON: `installed`, `version`, `installed_version`, `root`, `running`,
`running_version`, `this_copy_installed`), `--version` (`SkillBrewProctor 0.3.0`), `--dry-run` (with `--install` /
`--uninstall`: change files only, run no OS tool, start nothing). A source checkout never installs itself.

## Installing (unsigned builds)

The release assets are not code-signed yet (no Apple Developer ID / notarisation, no Windows Authenticode
certificate), so each OS warns once. The candidate downloads one file from the test page and opens it; it copies
itself into a per-user folder (no admin password), starts, and says it can go back to the test.

| OS | Asset | What the candidate sees and does |
|---|---|---|
| macOS 11+ | `SkillBrewProctor-macos-arm64.pkg` (Apple silicon) or `SkillBrewProctor-macos-x64.pkg` (Intel); the extension picks the one for the Mac's processor | Press **Open installer** on the extension's install page (or open the .pkg from the Chrome download bubble). While the .pkg is unsigned, macOS says it **cannot be opened** / **Apple could not verify** it: click **Done**, open **System Settings -> Privacy & Security**, click **Open Anyway** and confirm. In Installer click **Continue**, then **Install**. No admin password is needed (it installs for this user only). The app starts by itself; macOS shows a **"Background Items Added"** notification for the login item. The bare `.zip` (double-click `SkillBrewProctor.app`, same Open Anyway step) is still published for older extension builds. |
| Windows 10/11 x64 | `SkillBrewProctor-windows-x64.exe` | Double-click it. SmartScreen says **"Windows protected your PC"**: click **More info**, then **Run anyway**. (Chrome / Edge may first say the file "isn't commonly downloaded": choose **Keep** / **Keep anyway**.) A message box says it is installed and running. |
| Linux x86_64 | `SkillBrewProctor-linux-x86_64` | `chmod +x ~/Downloads/SkillBrewProctor-linux-x86_64 && ~/Downloads/SkillBrewProctor-linux-x86_64` (or the one-liner `f=$(mktemp) && curl -fsSL -o "$f" https://github.com/<owner>/<repo>/releases/latest/download/SkillBrewProctor-linux-x86_64 && chmod +x "$f" && "$f"`). It confirms with zenity / notify-send when available, else on the terminal. |

Verify a download with `SHA256SUMS.txt` from the same release (`shasum -a 256 -c SHA256SUMS.txt --ignore-missing`,
`sha256sum -c --ignore-missing SHA256SUMS.txt`, or PowerShell `Get-FileHash`).

Where it installs and how it starts at login (all per-user; `install.json` records exactly this, and self-removal
deletes exactly this):

| OS | Install directory (deleted on removal) | Login start | Record |
|---|---|---|---|
| macOS | `~/Library/Application Support/SkillBrewProctor/app/SkillBrewProctor.app` | LaunchAgent `~/Library/LaunchAgents/ai.skillbrew.proctor.plist` (RunAtLoad, KeepAlive unless it exits cleanly), loaded with `launchctl bootstrap gui/<uid>` | `~/Library/Application Support/SkillBrewProctor/install.json` |
| Windows | `%LOCALAPPDATA%\SkillBrewProctor\app\SkillBrewProctor.exe` | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value `SkillBrewProctor` | `%LOCALAPPDATA%\SkillBrewProctor\install.json` |
| Linux | `~/.local/share/skillbrew-proctor/app/skillbrew-proctor` | systemd user unit `~/.config/systemd/user/skillbrew-proctor.service` (`enable --now`); without a systemd user session, `~/.config/autostart/skillbrew-proctor.desktop` | `~/.local/state/skillbrew-proctor/install.json` |

Opening the download again upgrades in place (stops the installed copy, replaces it, restarts it; the sitting binding
is kept). A packaged build reports to `https://api.skillbrew.ai/ingest` unless `INGEST_URL` / `--ingest` says otherwise
(an `--ingest` given to `--install` is written into the login item).

## What it does on your machine (disclosure)

**It reads** (with your user's privileges, no admin rights): the list of running processes (executable path, start
time, parent), the code-signing identity of programs started during the test, TCP connections of remote-access apps
(and, on macOS, the byte counters of an inbound remote-access connection), the displays, keyboards, mice, cameras and
microphones attached and which microphone is the default input, whether this machine is a virtual machine or a remote
desktop session, which app is in front, the positions and capture-sharing flag of on-screen windows (never their titles
or contents) and how many key / mouse events the OS saw (counts only, never which keys).

**It may change, only while a test is running and only in your browser:**
- **close** other browser windows (every profile and incognito) and tabs of the test window that are not on the test
  site or a SkillBrew page, when the test page asks it to ("close other windows" before the test, and every 2 s during
  the test);
- **quit** other browsers that are open (macOS: asked to quit, so they save their session; Windows: `taskkill` without
  `/F`; Linux: SIGTERM);
- bring the test browser back to the front when another app takes it during the test (macOS). It pauses while you
  are in System Settings granting the permission it asked for, and it switches itself off when the test page goes
  away (a crashed tab or a closed window), so it can never trap you.

Apart from those browser windows and browsers it closes, quits or edits nothing, and it never reads your documents,
which keys you press, the screen's contents or window titles.

**It installs a login item, and removes it again.** Opening the downloaded app copies it into a per-user folder and
registers it to start at login (macOS LaunchAgent, Windows `HKCU\...\Run` value, Linux systemd user unit or XDG
autostart entry; see Installing), so a reboot mid-test does not stop proctoring. No admin rights, nothing outside your
user account. **It removes itself** when installed this way (an install record with `managed: true`): when the ingest
server says the sitting has ended or was terminated, or when the SkillBrew extension / test page asks it to
(`POST /uninstall`, honoured only if the server confirms the sitting is over, or nothing is bound and it has been idle
for 15 minutes), the agent deletes its install directory (only a directory carrying the installer's marker file that
contains the running agent; never anything else), its install record and its login-start entry. At the next login it
checks with the server and removes itself if its sitting is over, or if it has not been active for 12 hours and the
server cannot be reached. You can also remove it yourself at any time: `SkillBrewProctor --uninstall` (or delete the
folder and login item listed under Installing). A copy run from a source checkout never installs or deletes anything.

**It sends** to the SkillBrew ingest service, over HTTPS (plain HTTP only to an ingest on this same machine): the
events listed below (names of apps and devices, executable paths with your home directory replaced by `~`, signing
identities, peer IP addresses of inbound remote-access connections, at most 5 per finding), a heartbeat every few
seconds, and OS name / version / CPU architecture. No hostname, no user name. Every request carries the sitting's
agent key in `X-SB-Client-Key`; on a managed install the key is also kept in the per-user install record (readable by
your account only) so the login-time check can authenticate, and is deleted with it.

## Local control API

Served on `127.0.0.1:8791` only; the `Host` header must be loopback (blocks DNS rebinding).

| Route | Who may call |
|---|---|
| `GET /status` | anything on this machine (read-only; polling it keeps the focus guard on) |
| `GET /health` | anything on this machine (read-only): `{"ok": true, "agent", "version", "managed", "platform": "macos"\|"windows"\|"linux"}` |
| `POST /uninstall` | allowed `Origin`, no key: the agent decides. `200 {"ok": true, "scheduled": true, "reason"}` (then it removes itself, after the response is sent) only for a managed install whose bound sitting (else the one in `install.json`) is final per a fresh, keyed `GET /agent/status/<sid>`, or with no sitting at all after 15 min without activity. Otherwise `409 {"ok": false, "reason": "not_managed"\|"sitting_active"\|"server_unreachable"\|"recently_active"}` |
| `POST /session {"session_id", "key"}` | allowed `Origin`. Binding a new sitting needs no key only while the current binding is stale (nothing bound, no key, sitting over, or the server has not seen the page heartbeat for 20 s); replacing a live keyed binding needs `X-SB-Client-Key: <current key>` |
| `POST /guard {"enabled", "marker"?}`, `POST /guard/pull` | allowed `Origin` **and** `X-SB-Client-Key: <the sitting's agent key>` |
| `POST /browser {"action": "check"\|"close", "marker"?}` | allowed `Origin`; `close` also needs a bound sitting and its key |

Every POST needs an `Origin` in `AGENT_ALLOWED_ORIGINS` (comma-separated exact origins; default
`https://app.skillbrew.ai,http://localhost:3001,http://127.0.0.1:3001`) or the SkillBrew extension's
`chrome-extension://<id>`. Extension ids come from `EXTENSION_IDS` in `control_server.py` (empty until the Chrome Web
Store id is known: TODO), ids baked in at build time (`AGENT_EXTENSION_IDS=<id>,... python packaging/build.py`, the
release workflow reads the repository variable `AGENT_EXTENSION_IDS`), and `AGENT_EXTENSION_IDS` in the agent's
environment (developer builds; a login item does not inherit your shell's environment). An id is 32 letters `a`-`p`
(see `chrome://extensions`). CORS preflights (`OPTIONS`, including Chrome's Private Network Access header) are answered
for allowed origins only. The key must match `^[A-Za-z0-9._~+/=-]{1,128}$`
and is never logged or returned. Connections that send nothing are dropped after 5 s.

Env: `INGEST_URL` (must be `https://`, or `http://` to 127.0.0.0/8, `::1` or `localhost`; the agent refuses to start
otherwise), `AGENT_PORT`, `AGENT_INTERVAL_S` (default 5), `AGENT_ALLOWED_ORIGINS`. Developer-only:
`PROCTOR_DEV=1` with `PROCTOR_ALLOWLIST_FILE` (ignored in a frozen build or a managed install).

Every OS tool runs by its absolute system path (`/bin/ps`, `/usr/sbin/lsof`, `/usr/bin/codesign`, `/usr/bin/osascript`,
`/usr/sbin/system_profiler`, `%SystemRoot%\System32\...`) with a fixed minimal environment, never through `PATH`
(`toolrun.py`). A scan has one 12 s deadline for all its tool runs, and a heartbeat goes out every interval even while a
scan is still running. `system_profiler` output is cached (displays 10 s, cameras / audio 30 s), the VM probe runs once.

Modules: `agent.py` (scan orchestration, findings, entry point), `probes.py` (OS probes), `remote_live.py` (live
remote-session signals), `ingest_client.py` (transport, outbox, scheme check), `sitting.py` (binding, key, page
liveness, self-uninstall trigger), `control_server.py` (local API), `focus_guard.py` (focus return, browser sweep),
`signing.py` (code-signing identity, verified allowlist), `toolrun.py`, `browser_hygiene.py`, `install_state.py`,
`installer.py` (per-user install / upgrade, login item, notice), `uninstaller.py`, `version.py`.

## Packaging and releases

`packaging/build.py` runs PyInstaller (`packaging/SkillBrewProctor.spec`) in a temporary directory and writes to
`packaging/dist/release/` the asset(s) for the build OS: on macOS an ad-hoc-signed `SkillBrewProctor.app` (`LSUIElement`
so no Dock icon) zipped as `SkillBrewProctor-macos-arm64.zip` (Apple silicon) and/or `SkillBrewProctor-macos-x64.zip`
(Intel); `SkillBrewProctor-windows-x64.exe` (onefile, no console window); or `SkillBrewProctor-linux-x86_64` (onefile);
plus `SHA256SUMS.txt`, then runs the result with `--version` only. On macOS it also wraps the app in a per-user
installer package, `SkillBrewProctor-macos-arm64.pkg` / `-macos-x64.pkg` (`packaging/macpkg.py`). This is what the extension downloads
and opens. Only the CurrentUserHomeDirectory domain is enabled and PackageInfo is set to `auth="none"`, so there is no
admin password. The payload is a staging copy in `~/Library/Caches/ai.skillbrew.proctor.installer/` (not relocatable);
`postinstall` runs it with `--install` (the normal `installer.py` path: copy to Application Support, `install.json`,
LaunchAgent, start) and then deletes the staging copy. Files written by Installer are not quarantined, so only the
unsigned `.pkg` needs "Open Anyway". Set `MAC_INSTALLER_IDENTITY` to sign it with `productbuild --sign`. The zips are
still published for extension builds from before the .pkg. The macOS arch is `--target-arch arm64|x86_64|universal2`,
else universal2 when the building Python is universal2, else the build machine's arch; a universal2 build runs on both
and is written under both macOS names, a thin build only under its own (the arch is checked with `lipo`).
`python packaging/build.py --sums DIR` rewrites the checksum file over the assets in `DIR`.

The extension chooses the macOS .pkg from `chrome.runtime.getPlatformInfo().arch`: `"arm"` (or `"arm64"`) ->
`-macos-arm64.pkg`, `"x86-64"` -> `-macos-x64.pkg` (also right for an Intel Chrome under Rosetta).

`.github/workflows/release-agent.yml` builds on a pushed tag `agent-v<version>` (must equal `version.py`) or by hand:
macOS arm64 (`macos-latest`), macOS x64 (an Intel runner, `macos-15-intel`), Windows and Linux; it creates / updates that
GitHub release with the four assets and `SHA256SUMS.txt` (checked to cover all four). The release goes to
`RELEASE_REPO` (workflow input `release_repo`, else the repository variable `RELEASE_REPO`, else this repository). For
production that is a new **public** repository used only for agent releases (this repo is private, so candidates would
get a 404); publishing there needs the secret `RELEASE_REPO_TOKEN` (fine-grained, "Contents: read and write" on that
repo). The extension's `AGENT_RELEASE_BASE` is then `https://github.com/<RELEASE_REPO>/releases/latest/download`. The extension downloads
`<release_base>/<name>` with `release_base` defaulting to `https://github.com/<owner>/<repo>/releases/latest/download`,
which resolves to the newest non-draft, non-prerelease release of the repository.

## What it reports (source `agent`)

Every scan is diffed against the previous one. Each change is one event (`<type>` when it appears, `<type>_cleared`
when it goes away), plus `agent_hello` and an `agent_heartbeat` per scan.

| Event | How | Strike? |
|---|---|---|
| `remote_access_process` | **context only** (`flagged: false`, severity `info`): a catalogued remote-access app is running (AnyDesk, TeamViewer, Jump Desktop, Chrome Remote Desktop host, RustDesk, Parsec, Splashtop, VNC servers, NoMachine, ScreenConnect, macOS `screensharingd` / ARD ...). Idle apps prove nothing. Apple system binaries (CoreParsec's `parsecd`) are ignored | no |
| `remote_server_listening` | context only: a LISTEN socket owned by a catalogued app, or on a well-known remote-access port | no |
| `remote_inbound_connection` | context only: an inbound ESTABLISHED TCP connection owned by a catalogued remote-access process (local port = the app's own listening port or a well-known remote port, peer not loopback). Sockets are attributed only by pid -> executable path, so Apple's `/usr/libexec/parsecd` is never "Parsec". A LAN peer touching an idle AnyDesk, or an ARD console polling 3283, ends here | no |
| `remote_session_active` | **the one hard remote-access finding** (`flagged: true`, severity `high`): an inbound connection as above **plus** a live-session signal (`via`): `session_process` (a process that only runs during a session: macOS `ScreensharingAgent`, `TeamViewer_Desktop`) or `traffic` (the same peer connected for 3 consecutive scans and >= 256 KB moved over it, macOS `nettop`); or Windows `SM_REMOTESESSION` (`via: os`). One event per app. Outbound connections (to 5938, 7070 ...) are ignored: idle apps keep one to their relay | yes |
| `virtual_input_driver` | context only: keyboards / mice whose product name is on an exact allowlist of remote-tool drivers (`VIRTUAL_HID_NAMES`); never flagged by itself | no |
| `extra_input_device` | external keyboards / mice; context (`info`) when present in the first two scans (their union is the start baseline), flagged `medium` with `added_during_session: true` when plugged in after it | no |
| `extra_display` | more than one display, or a virtual display (BetterDisplay, Deskreen, spacedesk, Duet, DisplayLink, Sidecar/AirPlay ...) | no |
| `screen_capture_process` | OBS, ManyCam, XSplit, Loom, Camo, mmhmm, DeepFaceLive / FaceFusion / Avatarify (face-swap) ... | no (context only: running proves nothing) |
| `prohibited_process` | AI interview copilots (Cluely, Interview Coder, Final Round AI, LockedIn, Parakeet ...), ChatGPT / Claude / Copilot / Perplexity / Gemini apps, Zoom / Teams / Discord / Slack / WhatsApp / Telegram, remote-desktop *clients*, VM host apps. Context only (`info`, not flagged): the preflight will ask the candidate to close them | no |
| `virtual_media_device` `{name, kind, active, in_use}` | virtual cameras / microphones (OBS Virtual Camera, BlackHole, Loopback, VB-Audio ...). Installed = context (`info`, not flagged). `active: true` (severity `high`, flagged) only when it is the default input device (macOS `coreaudio_default_audio_input_device`; Windows: newest `Role:0` under `MMDevices\Audio\Capture`). A camera's in-use state is not readable, so cameras are always `active: false` | no |
| `vm_detected` | running inside a VM (`kern.hv_vmm_present`, DMI vendor, Win32_ComputerSystem) | no |

### System checks

All stdlib (subprocess + ctypes), counts and identities only (never key content, never window titles).

| Event / field | How | Flagged |
|---|---|---|
| `new_process` `{name, path (home as ~), pid, ppid, started_at, team_id, signer, signed}` | `ps -axo pid=,ppid=,lstart=,comm=` diffed against the start set (first scan after binding); code signing via `codesign -dv --verbose=2` (cached per app bundle; Apple system paths are not looked up); Windows: `Get-CimInstance Win32_Process` JSON + `Get-AuthenticodeSignature`. Reported after 2 consecutive scans, once per executable path, max 200 per sitting, agent's own children ignored, no `_cleared` event | no (info) |
| `ai_tool_running` `{name, path, team_id, bundle_id, match}` | `AI_TOOLS` catalogue matched by code-signing team id, then bundle id (Info.plist), then process name, so a renamed binary is still found when its signature or bundle id is known | no (info) |
| `capture_excluded_window` `{owner_name, owner_pid, team_id, bundle_id, bounds, screen_fraction, layer, alpha, sharing_state}` | `CGWindowListCopyWindowInfo` (on-screen only): `kCGWindowSharingState == 0`, alpha > 0, >= 2% of a display, owner not allowlisted, present on 2 scans. Exempt only on a **verified** signature (`codesign --verify --strict -R="anchor apple"` for Apple platform binaries, `-R="anchor apple generic"` plus a listed team id, or a listed signed identifier under a Developer ID), or a SIP system path; an Info.plist bundle id alone never exempts. Cached per bundle path + mtime; `_cleared` when gone. **Only emitted when the reliability gate passes** (see limits) | yes, high |
| heartbeat `input_counters` `{window_ms, hw_key_events, all_key_events, hw_mouse_events, all_mouse_events}` | `CGEventSourceCounterForEventType`, HID-system state (hardware) vs combined-session state (hardware + software-posted), key = keyDown, mouse = down/moved/scroll; delta since the previous scan; no permission. Omitted on other platforms and on the first scan of a sitting (never zeros for "unknown") | n/a |
| `synthetic_input_os` `{window_ms, synthetic_key_events, synthetic_mouse_events, frontmost_app}` | `all - hw` key events > 5 in a window while a browser is frontmost, on 2 consecutive windows | yes, high |
| `hid_attached` `{vendor_id, product_id, name, transport}` | keyboard / mouse that appears after the first scan (`hidutil list`; Windows `Get-PnpDevice` InstanceId VID/PID). Devices present at start stay context in `extra_input_device`. A device attached mid-sitting therefore also produces the (older) `extra_input_device` medium event | yes, medium |
| heartbeat `frontmost_app` `{name, bundle_id, pid}` | `lsappinfo front` + `lsappinfo info -only name,bundleid,pid`; Windows `GetForegroundWindow` | n/a |
| heartbeat `window_probe` `{reliable, windows}` | extra: whether the window-sharing signal is trustworthy on this machine, so "no hidden windows" can be told from "the OS cannot say" | n/a |

Windows status: process / signature / HID parsers are written and unit-tested on captured-format samples only (never run on
real Windows). TODO (needs a native helper, not stdlib): `capture_excluded_window` (`GetWindowDisplayAffinity` /
`WDA_EXCLUDEFROMCAPTURE` per top-level window) and injected-input detection (`LLKHF_INJECTED` / `LLMHF_INJECTED` from a
low-level hook, or Raw Input device handles), so `input_counters` / `synthetic_input_os` are absent on Windows.

Hysteresis: a finding is announced, and later cleared, only after 2 consecutive scans agree (`stabilize` in
`agent.py`), so a process that blinks in the list or a connection seen once produces no event.

Strikes go through the same lockdown state machine as the extension (`AGENT_STRIKE_TYPES` in `ingest-service/lockdown.js`:
`remote_session_active`, `browser_remote_debugging`). Parsers are pure functions over captured `ps` / `lsof` /
`netstat` text; fixtures are in `tests/fixtures/`.

## Limits (read before trusting it)

- It runs with the candidate's privileges, so a determined candidate can kill it. The app reports `agent_missing`
  when a previously seen agent stops answering, and the ingest marks it stale after 20 s (`GET /agent/status/<sid>`).
  Production needs a signed, notarised build with a watchdog and a challenge-response (the server sends a nonce, the
  agent signs it) so a fake agent cannot answer `/status`.
- A TeamViewer / AnyDesk / Parsec session normally travels through the vendor's relay or over UDP, which looks
  like an outbound connection (or none in `lsof -iTCP`) and is deliberately not flagged. Inbound direct connections
  count only with a live-session signal; on Windows there is no per-connection byte counter, so there only the
  session-process signal and RDP (`SM_REMOTESESSION`) count. The session-process names and the traffic thresholds
  (`remote_live.py`) are unverified against real sessions. Remote *input* is a separate step.
- Matching is by process / device name. A renamed binary passes. Kernel-level input injection that presents itself
  as a normal USB keyboard is indistinguishable from one.
- `capture_excluded_window` depends on `kCGWindowSharingState`. On the dev Mac (macOS 26.6, this process without Screen
  Recording permission) the OS reports state 0 ("not shared") for every ordinary window (Code, Brave, Calendar, Dock ...), so
  the signal cannot tell a hidden overlay from a normal window. The probe therefore trusts the value only when at least one
  normal (layer 0) window reports 1 or 2, and otherwise reports nothing (`window_probe.reliable: false`). We do not request
  Screen Recording permission; whether granting it makes the value truthful is unverified.
- `synthetic_input_os` also fires for legitimate software input (text expanders, password-manager autotype, accessibility
  tools, Karabiner): the verdict engine has an accommodation flag for that. Mouse counters differ slightly between the two
  states even with no software input (about 650 events since boot on the dev Mac), so only key counts drive a finding.
- AI-tool team ids / bundle ids in `AI_TOOLS` and the allowlist ids are from memory and unverified (no such app is installed
  on the dev Mac to run `codesign -dv` against); the name fallback does not depend on them.
- Tested on macOS 26 (Apple Silicon): on the dev Mac it correctly reported the Chrome Remote Desktop host and
  Parsec that were installed. The Windows and Linux probes are written against documented command output and are
  unit-tested on captured samples, but have not been run on real Windows / Linux machines.
