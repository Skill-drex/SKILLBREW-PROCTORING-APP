// Key-value store of the engine (event log, outboxes, session and lockdown state): JSON files in the app's data
// folder, readable by this user only. Same functions as the extension's IndexedDB store.
// Keys of one group share a file, so they change together: state, events and outboxes must never disagree after a
// crash. Each write goes to a temporary file that then replaces the old one, so a crash leaves the old or the new
// content, never half of one. A file that cannot be parsed counts as missing (and is kept aside for support).
import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";

const KEY_RE = /^[a-z_]{1,40}$/;
const GROUP = { state: "recorder", events: "recorder", outboxes: "recorder" };
const groupOf = (key) => {
  if (!KEY_RE.test(key)) throw new Error(`bad key: ${key}`);
  return Object.hasOwn(GROUP, key) ? GROUP[key] : key;
};
const fileOf = (group) => {
  if (!globalThis.SBDataDir) throw new Error("SBDataDir is not set");
  return path.join(globalThis.SBDataDir, `${group}.json`);
};

// Reads and writes run one at a time, in the order they were asked for.
let chain = Promise.resolve();
const serial = (fn) => {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
};

async function readGroup(group) {
  const file = fileOf(group);
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    await rename(file, `${file}.corrupt`).catch(() => {});
    return {};
  }
}

async function writeGroup(group, value) {
  const file = fileOf(group);
  const tmp = `${file}.tmp`;
  const fh = await open(tmp, "w", 0o600);
  try {
    await fh.writeFile(JSON.stringify(value));
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, file);
}

export const idbGetMany = (keys) =>
  serial(async () => {
    const groups = {};
    const out = {};
    for (const k of keys) {
      const g = groupOf(k);
      groups[g] ??= await readGroup(g);
      out[k] = groups[g][k];
    }
    return out;
  });

export async function idbSetMany(entries) {
  // Copied now: the caller may change the objects before the write's turn comes.
  const byGroup = {};
  for (const [k, v] of Object.entries(entries)) (byGroup[groupOf(k)] ??= {})[k] = JSON.parse(JSON.stringify(v ?? null));
  await serial(async () => {
    await mkdir(globalThis.SBDataDir, { recursive: true, mode: 0o700 });
    for (const [g, values] of Object.entries(byGroup)) {
      // A write that covers the whole group needs no read (state + events + outboxes are always written together).
      const members = Object.keys(GROUP).filter((k) => GROUP[k] === g);
      const whole = (members.length ? members : [g]).every((k) => k in values);
      await writeGroup(g, whole ? values : { ...(await readGroup(g)), ...values });
    }
  });
}
