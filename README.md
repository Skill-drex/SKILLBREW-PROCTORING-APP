# SkillBrew Proctor desktop app

The desktop companion for SkillBrew proctored assessments. Candidates don't come here directly: the SkillBrew Proctor
Chrome extension downloads the right installer from this repository's
[latest release](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest) and walks them through it.
The app runs only for the assessment and removes itself afterwards.

- What it collects and why: [privacy policy](https://skill-drex.github.io/SKILLBREW-PROCTORING-APP/privacy-policy.html)
- How it works, what it may close or quit, and how it removes itself: [proctor-agent/README.md](proctor-agent/README.md)
- Support: support@skillbrew.ai

## Release assets

| File | For |
|---|---|
| [SkillBrewProctor-macos-arm64.zip](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest/download/SkillBrewProctor-macos-arm64.zip) | macOS, Apple silicon |
| [SkillBrewProctor-macos-x64.zip](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest/download/SkillBrewProctor-macos-x64.zip) | macOS, Intel |
| [SkillBrewProctor-windows-x64.exe](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest/download/SkillBrewProctor-windows-x64.exe) | Windows 10/11, x64 |
| [SkillBrewProctor-linux-x86_64](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest/download/SkillBrewProctor-linux-x86_64) | Linux, x86-64 |
| [SHA256SUMS.txt](https://github.com/Skill-drex/SKILLBREW-PROCTORING-APP/releases/latest/download/SHA256SUMS.txt) | checksums of the above |

The builds are not code-signed yet, so macOS (Gatekeeper) and Windows (SmartScreen) warn once; the extension's install
page shows the exact steps.

## Releasing

Bump `proctor-agent/version.py`, then push a tag `agent-v<version>` (or run the **release-agent** workflow by hand).
GitHub Actions tests and builds on macOS (Apple silicon and Intel), Windows and Ubuntu, and publishes the release here.
Set the repository variable `AGENT_EXTENSION_IDS` to the Chrome Web Store extension id before releasing, so the app
accepts requests from the published extension.

`docs/` is the GitHub Pages site (privacy policy and the page shown after the extension removes itself).
