// Installers for macOS, Windows and Linux (scripts/package.mjs runs this after building the bundled agent).
// Signed when the platform's certificate is configured in the environment (CSC_LINK, WIN_CSC_LINK, APPLE_* for
// notarisation); otherwise an unsigned build.
const signed = !!(process.env.CSC_LINK || process.env.CSC_NAME);

module.exports = {
  appId: "ai.skillbrew.proctor.app",
  productName: "SkillBrew Proctor",
  executableName: undefined,
  directories: { output: process.env.SB_OUT || "release", buildResources: "build" },
  files: ["package.json", "src/main/**", "src/engine/**", "dist/preload.cjs", "!**/node_modules/**"],
  extraResources: [{ from: process.env.SB_AGENT_BUILD, to: "agent" }],
  asar: true,
  npmRebuild: false,
  publish: null,
  protocols: [{ name: "SkillBrew Proctor", schemes: ["skillbrew-proctor"] }],
  // Turned off in the shipped program itself, so they cannot be switched back on from outside: running it as plain
  // Node, NODE_OPTIONS, the debugger, and loading the app's code from anywhere but its checked archive.
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    enableCookieEncryption: false, // would ask for the keychain password on unsigned macOS builds
    resetAdHocDarwinSignature: !signed,
  },
  mac: {
    target: ["dmg"],
    category: "public.app-category.education",
    artifactName: "SkillBrewProctor-mac-${arch}.${ext}",
    icon: "build/icon.png",
    hardenedRuntime: signed,
    gatekeeperAssess: false,
    identity: signed ? undefined : "-",
    notarize: signed && !!process.env.APPLE_TEAM_ID,
    entitlements: "build/entitlements.mac.plist",
    entitlementsInherit: "build/entitlements.mac.plist",
    extendInfo: {
      NSAppleEventsUsageDescription: "SkillBrew Proctor closes your other browser windows before and during your test. The test itself stays open.",
    },
  },
  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    artifactName: "SkillBrewProctor-windows-x64.${ext}",
    icon: "build/icon.png",
  },
  deb: { packageName: "skillbrew-proctor" }, // DEB_PACKAGE in src/main/self-remove.mjs
  // Per user, no administrator password. The app uses the silent uninstaller to remove itself after a sitting.
  nsis: { oneClick: true, perMachine: false, runAfterFinish: true, deleteAppDataOnUninstall: true, uninstallDisplayName: "SkillBrew Proctor" },
  linux: {
    target: [{ target: "AppImage", arch: ["x64"] }, { target: "deb", arch: ["x64"] }],
    artifactName: "SkillBrewProctor-linux-${arch}.${ext}",
    executableName: "skillbrew-proctor",
    category: "Education",
    icon: "build/icon.png",
    maintainer: "SkillBrew <support@skillbrew.ai>",
    mimeTypes: ["x-scheme-handler/skillbrew-proctor"],
  },
};
delete module.exports.executableName;
