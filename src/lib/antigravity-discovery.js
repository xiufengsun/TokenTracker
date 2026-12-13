"use strict";

// Bounded discovery of Antigravity (`agy`) session roots that live outside
// `~/.gemini`. T3 Code and Orca keep separate brain/ directories per profile
// or session. Discovery never walks the rest of the filesystem.
//
// Default T3 Code pattern (issue #1124):
//   ~/.t3/userdata/providers/antigravity/<profile-id>/antigravity-acp/brain
//
// TOKENTRACKER_T3_HOME relocates the T3 state directory (the `.t3` root).
// T3 Code has a setting of its own for that directory, T3CODE_HOME, which is
// read when TOKENTRACKER_T3_HOME is not set, so an installation that lives
// somewhere else is found without a second setting (issue #1185).
// Extra search parents can be passed in for a WSL T3 home or a non-default
// host.

const fs = require("node:fs/promises");
const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { shouldProbeNative } = require("./wsl-probe");

const T3_ANTIGRAVITY_REL = path.join("userdata", "providers", "antigravity");
const ACP_BRAIN_REL = path.join("antigravity-acp", "brain");

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function expandHome(value, home) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  if (text === "~") return path.resolve(home);
  if (text.startsWith("~/") || text.startsWith("~\\")) {
    return path.resolve(home, text.slice(2));
  }
  return path.isAbsolute(text) ? path.resolve(text) : path.resolve(home, text);
}

// The T3 state directory: this app's own setting first, so that it can
// still point somewhere T3 Code itself does not, then T3 Code's.
function resolveT3Home({ home = os.homedir(), env = process.env } = {}) {
  const override = trimmed(env?.TOKENTRACKER_T3_HOME) || trimmed(env?.T3CODE_HOME);
  if (override) return expandHome(override, home);
  return path.join(home, ".t3");
}

// Whether a T3 home was named rather than assumed. Only then is a missing one
// worth a line in the status: most installations have no T3 Code at all.
function t3HomeIsNamed(env = process.env) {
  return Boolean(trimmed(env?.TOKENTRACKER_T3_HOME) || trimmed(env?.T3CODE_HOME));
}

function resolveT3AntigravityParent(options = {}) {
  return path.join(resolveT3Home(options), T3_ANTIGRAVITY_REL);
}

function resolveOrcaAppDataDir({ home, env, platform }) {
  // Orca stores userData under Electron's appData/orca directory.
  switch (platform) {
    case "darwin":
      return path.join(home, "Library", "Application Support");
    case "win32":
      return env.APPDATA || path.join(home, "AppData", "Roaming");
    case "linux":
      return path.isAbsolute(env.XDG_CONFIG_HOME || "")
        ? env.XDG_CONFIG_HOME
        : path.join(home, ".config");
    default:
      return null;
  }
}

function resolveOrcaAgyParent({ home, env, platform }) {
  const appData = resolveOrcaAppDataDir({ home, env, platform });
  return appData ? path.join(appData, "orca", "agy-sessions") : null;
}

function resolveOrcaAntigravityChatParent({ home, env, platform }) {
  const appData = resolveOrcaAppDataDir({ home, env, platform });
  return appData ? path.join(appData, "orca", "antigravity-chat") : null;
}

function realpathOrSelf(target) {
  try {
    return fssync.realpathSync(target);
  } catch (_err) {
    return path.resolve(target);
  }
}

function pathWithin(filePath, root) {
  if (typeof filePath !== "string" || typeof root !== "string") return false;
  const relative = path.relative(root, filePath);
  return Boolean(
    relative &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative),
  );
}

async function discoverAntigravityHostBrainDirs({
  home = os.homedir(),
  env = process.env,
  parents = null,
  platform = process.platform,
} = {}) {
  const searchParents = [];
  const seenParents = new Set();
  const addParent = (dir, brainRelative, details = {}) => {
    if (!dir || typeof dir !== "string") return;
    const resolved = path.resolve(dir);
    const key = realpathOrSelf(resolved);
    if (seenParents.has(key)) return;
    seenParents.add(key);
    searchParents.push({ parent: resolved, brainRelative, details });
  };

  const probeNative = platform !== "win32" || shouldProbeNative(env);
  const t3Parent = probeNative ? resolveT3AntigravityParent({ home, env }) : null;
  if (probeNative) {
    addParent(t3Parent, ACP_BRAIN_REL);
  }
  if (Array.isArray(parents)) {
    for (const parent of parents) addParent(parent, ACP_BRAIN_REL);
  }
  if (probeNative) {
    addParent(resolveOrcaAgyParent({ home, env, platform }), "brain", { host: "Orca" });
    addParent(resolveOrcaAntigravityChatParent({ home, env, platform }), "brain", { host: "Orca" });
  }

  const seenBrains = new Set();
  const brainDirs = [];
  const reports = [];

  for (const { parent, brainRelative, details } of searchParents) {
    let entries;
    try {
      entries = await fs.readdir(parent, { withFileTypes: true });
    } catch (err) {
      reports.push({
        path: parent,
        state: err?.code === "ENOENT" ? "absent" : "unreadable",
        error: err?.code || err?.message || "error",
        brainDirs: [],
        ...details,
        ...(parent === t3Parent && t3HomeIsNamed(env) ? { explicit: true } : {}),
      });
      continue;
    }

    const profileBrainDirs = [];
    for (const entry of entries) {
      const brainDir = path.join(parent, entry.name, brainRelative);
      let st;
      try {
        st = await fs.stat(brainDir);
      } catch (err) {
        if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
          reports.push({ path: brainDir, state: "unreadable", error: err?.code || "error", brainDirs: [], ...details });
        }
        continue;
      }
      if (!st.isDirectory()) continue;
      const key = realpathOrSelf(brainDir);
      if (seenBrains.has(key)) continue;
      seenBrains.add(key);
      profileBrainDirs.push(brainDir);
    }

    profileBrainDirs.sort((a, b) => a.localeCompare(b));
    brainDirs.push(...profileBrainDirs);
    reports.push({
      path: parent,
      state: profileBrainDirs.length > 0 ? "ok" : "empty",
      brainDirs: profileBrainDirs,
      ...details,
    });
  }

  brainDirs.sort((a, b) => a.localeCompare(b));
  return { brainDirs, reports };
}

function hostDiscoveryIncomplete(reports, knownFiles = null) {
  const known = knownFiles instanceof Set ? knownFiles : new Set(knownFiles || []);
  for (const report of reports || []) {
    if (report.state === "unreadable") return true;
    // A previously tracked profile can disappear even while its parent and
    // other profiles remain readable. Do not reconcile away its ledger.
    const tracked = Array.from(known).filter((filePath) => pathWithin(filePath, report.path));
    if (tracked.some((filePath) => !(report.brainDirs || []).some((root) => pathWithin(filePath, root)))) {
      return true;
    }
  }
  // WSL home discovery may fail before it can produce a parent report. A
  // previously tracked host root without any coverage is not a complete scan.
  for (const filePath of known) {
    if (!orcaConversationId(filePath) && !/[\\/]userdata[\\/]providers[\\/]antigravity[\\/]/.test(filePath)) continue;
    if (!(reports || []).some((report) => pathWithin(filePath, report.path))) return true;
  }
  return false;
}

function antigravityConversationId(filePath) {
  return filePath.match(/[\\/]brain[\\/]([^\\/]+)[\\/]\.system_generated[\\/]logs[\\/]transcript\.jsonl$/)?.[1];
}

function orcaConversationId(filePath) {
  if (!/[\\/]orca[\\/](?:agy-sessions|antigravity-chat)[\\/][^\\/]+[\\/]brain[\\/]/i.test(filePath)) return null;
  return antigravityConversationId(filePath);
}

// Mirrors resolveAntigravityDbPath in rollout.js: <root>/conversations/<id>.db.
function antigravityDbExists(filePath) {
  const m = filePath.match(/^(.*)[\\/]brain[\\/]([^\\/]+)[\\/]\.system_generated[\\/]logs[\\/]transcript.*\.jsonl$/);
  if (!m) return false;
  const db = fssync.statSync(path.join(m[1], "conversations", `${m[2]}.db`), { throwIfNoEntry: false });
  return Boolean(db?.isFile());
}

function antigravityTranscriptSize(filePath) {
  const transcript = fssync.statSync(filePath, { throwIfNoEntry: false });
  if (transcript?.isFile()) return transcript.size;
  const fullPath = path.join(path.dirname(filePath), "transcript_full.jsonl");
  const full = fssync.statSync(fullPath, { throwIfNoEntry: false });
  return full?.isFile() ? full.size : 0;
}

// The same conversation can appear in Orca and in another discovered
// location. Count it from one path and never move a ledger between copies:
// once a conversation has a cursor, only its tracked path is read, even if
// that path disappears. A conversation seen for the first time is read from
// one copy, preferring one with its conversation database, then the longer
// transcript, then a non-Orca path.
function dedupeOrcaAntigravityConversations(files, knownFiles) {
  const orcaIds = new Set([...files, ...knownFiles].map(orcaConversationId).filter(Boolean));
  if (orcaIds.size === 0) return files;
  const trackedIds = new Set();
  for (const filePath of knownFiles) {
    const id = antigravityConversationId(filePath);
    if (orcaIds.has(id)) trackedIds.add(id);
  }
  const groups = new Map();
  for (const filePath of files) {
    const id = antigravityConversationId(filePath);
    if (!orcaIds.has(id)) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(filePath);
  }
  const suppressed = new Set();
  for (const [id, copies] of groups) {
    if (trackedIds.has(id)) {
      for (const copy of copies) {
        if (!knownFiles.has(copy)) suppressed.add(copy);
      }
      continue;
    }
    if (copies.length < 2) continue;
    const ranked = copies.map((filePath, index) => {
      // A file can disappear after discovery; rank it last and let the
      // parser handle the changing inventory.
      try {
        return { filePath, index, db: antigravityDbExists(filePath), size: antigravityTranscriptSize(filePath) };
      } catch (_err) {
        return { filePath, index, db: false, size: -1 };
      }
    });
    ranked.sort((a, b) =>
      Number(b.db) - Number(a.db) ||
      b.size - a.size ||
      Number(Boolean(orcaConversationId(a.filePath))) - Number(Boolean(orcaConversationId(b.filePath))) ||
      a.index - b.index);
    for (const { filePath } of ranked.slice(1)) suppressed.add(filePath);
  }
  return files.filter((filePath) => !suppressed.has(filePath));
}

// Compare the combined native/WSL/T3 inventory by physical path, retaining
// the existing cursor's spelling so adding an alias does not replay usage.
function mergeAntigravityInventories(inventories, knownFiles = null) {
  const knownByRealpath = new Map();
  for (const filePath of knownFiles || []) {
    const key = realpathOrSelf(filePath);
    if (!knownByRealpath.has(key)) knownByRealpath.set(key, filePath);
  }
  const files = new Map();
  for (const inventory of inventories || []) {
    for (const filePath of inventory.files || []) {
      const key = realpathOrSelf(filePath);
      if (!files.has(key)) files.set(key, knownByRealpath.get(key) || filePath);
    }
  }
  return Array.from(files.values());
}

function formatAntigravityHostStatus(reports) {
  const lines = [];
  for (const report of reports || []) {
    const host = report.host || "T3";
    if (report.state === "absent") {
      // Nothing to say about a default directory that was never there. A T3
      // home that was named and is missing is another matter: silence would
      // send the user looking where nothing is being read.
      if (report.explicit) lines.push(`${host} parent absent (${report.path})`);
      continue;
    }
    if (report.state === "unreadable") {
      lines.push(`${host} parent unreadable (${report.path}: ${report.error || "error"})`);
      continue;
    }
    if (report.state === "empty") {
      lines.push(`${host} parent empty (${report.path})`);
      continue;
    }
    for (const brainDir of report.brainDirs || []) {
      // Report the antigravity-acp root (parent of brain/), which is the
      // profile root users recognize.
      lines.push(`${host}: ${path.dirname(brainDir)}`);
    }
  }
  return lines;
}

module.exports = {
  ACP_BRAIN_REL,
  T3_ANTIGRAVITY_REL,
  dedupeOrcaAntigravityConversations,
  discoverAntigravityHostBrainDirs,
  formatAntigravityHostStatus,
  hostDiscoveryIncomplete,
  mergeAntigravityInventories,
  pathWithin,
  resolveT3AntigravityParent,
  resolveT3Home,
};
