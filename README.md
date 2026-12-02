# SkillBrew Proctor desktop app

The desktop companion for SkillBrew proctored assessments. The candidate takes the test in Chrome; this app runs in the
background for the sitting (lockdown, calibration, system checks) and removes itself afterwards.

Download the installer for your computer from the
[latest release](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest).

- What it collects and why: [privacy policy](https://skill-drex.github.io/SKILLBREW-PROCTORING-APP/privacy-policy.html)
- What the bundled agent checks, what it may close or quit, and how it removes itself: [proctor-agent/README.md](proctor-agent/README.md)
- Support: support@skillbrew.ai

## Release assets

| File | For |
|---|---|
| [SkillBrewProctor-mac-arm64.dmg](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest/download/SkillBrewProctor-mac-arm64.dmg) | macOS, Apple silicon |
| [SkillBrewProctor-mac-x64.dmg](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest/download/SkillBrewProctor-mac-x64.dmg) | macOS, Intel |
| [SkillBrewProctor-windows-x64.exe](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest/download/SkillBrewProctor-windows-x64.exe) | Windows 10/11, x64 |
| [SkillBrewProctor-linux-x86_64.AppImage](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest/download/SkillBrewProctor-linux-x86_64.AppImage) | Linux, x86-64 |
| [SkillBrewProctor-linux-amd64.deb](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest/download/SkillBrewProctor-linux-amd64.deb) | Debian / Ubuntu |
| [SHA256SUMS.txt](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest/download/SHA256SUMS.txt) | checksums of the above |

The builds are not code-signed yet, so macOS asks once (System Settings > Privacy & Security > Open Anyway) and
Windows SmartScreen asks once (More info > Run anyway).

Older releases tagged `agent-v*` are the standalone agent used by the retired Chrome extension.

## Releasing

**App:** bump `proctor-app/package.json` "version", then push a tag `app-v<version>` (or run the **release-app**
workflow by hand). It builds on macOS (Apple silicon and Intel), Windows and Ubuntu and publishes the release here.

**Agent only (legacy):**
Bump `proctor-agent/version.py`, then push a tag `agent-v<version>` (or run the **release-agent** workflow by hand).
GitHub Actions tests and builds on macOS (Apple silicon and Intel), Windows and Ubuntu, and publishes the release here.
Set the repository variable `AGENT_EXTENSION_IDS` to the Chrome Web Store extension id before releasing, so the app
accepts requests from the published extension.

`docs/` is the GitHub Pages site (privacy policy and the page shown after the extension removes itself).
