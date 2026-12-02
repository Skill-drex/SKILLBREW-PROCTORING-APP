// Flags other enabled extensions that could leak or capture the test: remote control, screen capture,
// screenshot/recording, AI assistants. Heuristic (name + permissions); it only flags, it never disables anything.
const NAME_RULES = [
  ["remote_access", /remote|anydesk|teamviewer|chrome remote desktop|rdp\b|vnc|screen ?(share|cast)|\bmeet\b.*(share|present)/i],
  ["screenshot_or_recording", /screen ?(shot|record|capture)|screenshot|recorder|loom|vidyard|awesome screenshot|nimbus|lightshot|fireshot/i],
  ["ai_assistant", /chat ?gpt|\bgpt\b|openai|copilot|gemini|claude|bard|perplexity|\bai\b|assistant|answer|solver|homework|quizlet|chegg|brainly|grammarly|monica|sider/i],
];
const CAPTURE_PERMISSIONS = ["desktopCapture", "tabCapture", "pageCapture", "clipboardRead", "debugger", "proxy"];
// A side panel sits next to the test page and can show anything (most AI sidebars use it); a host pattern for every
// site lets an extension read and inject into the test page itself. Renamed extensions dodge the name rules, these do not.
const PANEL_PERMISSIONS = ["sidePanel"];
const ALL_SITES = /^(<all_urls>|\*:\/\/\*\/\*|https?:\/\/\*\/\*)$/;

export function classifyExtension(ext) {
  const reasons = [];
  for (const [reason, re] of NAME_RULES) if (re.test(`${ext.name || ""} ${ext.shortName || ""}`)) reasons.push(reason);
  const perms = (ext.permissions || []).filter((p) => CAPTURE_PERMISSIONS.includes(p));
  if (perms.length) reasons.push("capture_permission");
  if ((ext.permissions || []).some((p) => PANEL_PERMISSIONS.includes(p))) reasons.push("side_panel");
  if ((ext.hostPermissions || []).some((h) => ALL_SITES.test(h))) reasons.push("reads_all_sites");
  if (ext.installType === "development") reasons.push("unpacked_development");
  return { reasons, permissions: perms };
}

// -> [{ id, name, reasons, permissions }] for enabled, non-theme extensions other than ourselves.
export function auditExtensions(all, { ownId, allowIds = [] } = {}) {
  return all
    .filter((e) => e.enabled && e.id !== ownId && e.type !== "theme" && !allowIds.includes(e.id))
    .map((e) => ({ id: e.id, name: e.name, ...classifyExtension(e) }))
    .filter((e) => e.reasons.length);
}
