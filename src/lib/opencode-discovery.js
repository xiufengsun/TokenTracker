"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { expandHome } = require("./scan-roots");
const wsl = require("./wsl-probe");

function resolveOrcaAppDataDir({ home, env = process.env, platform = process.platform } = {}) {
  if (!home || typeof home !== "string") return null;
  switch (platform) {
    case "darwin":
      return path.join(home, "Library", "Application Support");
    case "win32":
      return (typeof env?.APPDATA === "string" && env.APPDATA.trim()) ||
        path.join(home, "AppData", "Roaming");
    case "linux":
      return path.isAbsolute(env?.XDG_CONFIG_HOME || "")
        ? env.XDG_CONFIG_HOME
        : path.join(home, ".config");
    default:
      return null;
  }
}

function resolveOrcaOpencodeParent({ home, env = process.env, platform = process.platform } = {}) {
  const appData = resolveOrcaAppDataDir({ home, env, platform });
  if (!appData) return null;
  return path.join(appData, "orca", "managed-data-accounts", "opencode");
}

function realpathOrSelf(target) {
  try {
    return fs.realpathSync(target);
  } catch (_err) {
    return path.resolve(target);
  }
}

function isDirectorySync(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch (_err) {
    return false;
  }
}

function discoverOrcaOpencodeRoots({ home, env = process.env, platform = process.platform } = {}) {
  if (!home || typeof home !== "string") return [];
  if (platform === "win32" && !wsl.shouldProbeNative(env)) return [];
  const parent = resolveOrcaOpencodeParent({ home, env, platform });
  if (!parent) return [];

  let entries;
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch (_err) {
    return [];
  }

  const seen = new Set();
  const roots = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(parent, entry.name, "data", "opencode");
    if (!isDirectorySync(candidate)) continue;
    const key = realpathOrSelf(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(path.resolve(candidate));
  }
  roots.sort((a, b) => a.localeCompare(b));
  return roots;
}

function parseOpencodeHomesEnv(raw, home) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const out = [];
  for (const part of raw.split(path.delimiter)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const expanded = expandHome(trimmed, home);
    if (expanded) out.push(expanded);
  }
  return out;
}

function resolveOpencodeNativeRoots({
  home,
  env = process.env,
  platform = process.platform,
  allowHomeFallback = true,
} = {}) {
  const envHome =
    (platform === "win32"
      ? (typeof env?.USERPROFILE === "string" && env.USERPROFILE.trim()) ||
        (typeof env?.HOME === "string" && env.HOME.trim())
      : (typeof env?.HOME === "string" && env.HOME.trim()) ||
        (typeof env?.USERPROFILE === "string" && env.USERPROFILE.trim())) || "";
  const effectiveHome =
    (typeof home === "string" && home.trim()) ||
    envHome ||
    (allowHomeFallback ? os.homedir() : "");
  const fallbackBase = effectiveHome || os.homedir();

  const explicitPrimary = typeof env?.OPENCODE_HOME === "string" ? env.OPENCODE_HOME.trim() : "";
  const xdgDataHome = typeof env?.XDG_DATA_HOME === "string" ? env.XDG_DATA_HOME.trim() : "";

  let primary = null;
  if (explicitPrimary) {
    primary = expandHome(explicitPrimary, fallbackBase);
  } else if (xdgDataHome) {
    const expandedXdg = expandHome(xdgDataHome, fallbackBase);
    if (expandedXdg) primary = path.join(expandedXdg, "opencode");
  } else if (effectiveHome) {
    primary = path.join(path.resolve(effectiveHome), ".local", "share", "opencode");
  }

  const probeNative = platform !== "win32" || wsl.shouldProbeNative(env);
  const extraCandidates = [];
  if (probeNative) {
    if (effectiveHome) {
      extraCandidates.push(...discoverOrcaOpencodeRoots({ home: effectiveHome, env, platform }));
    }
    for (const dir of parseOpencodeHomesEnv(env?.TOKENTRACKER_OPENCODE_HOMES, fallbackBase)) {
      if (isDirectorySync(dir)) extraCandidates.push(dir);
    }
  }

  const seen = new Set();
  const roots = [];
  const extra = [];
  if (primary) {
    const resolvedPrimary = path.resolve(primary);
    seen.add(realpathOrSelf(resolvedPrimary));
    roots.push(resolvedPrimary);
  }
  for (const candidate of extraCandidates) {
    const resolved = path.resolve(candidate);
    const key = realpathOrSelf(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    extra.push(resolved);
    roots.push(resolved);
  }

  return {
    primary: primary ? path.resolve(primary) : null,
    extra,
    roots,
  };
}

function resolveOpencodeDbCursorKey(dbPath) {
  return path.resolve(dbPath);
}

function normalizePart(value) {
  return typeof value === "string" ? value.trim() : "";
}

function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function messageTokenScore(entry) {
  const tokens = entry?.data?.tokens;
  if (!tokens || typeof tokens !== "object") return 0;
  return (
    toCount(tokens.input) +
    toCount(tokens.output) +
    toCount(tokens.reasoning) +
    toCount(tokens.cache?.read) +
    toCount(tokens.cache?.write)
  );
}

function candidateBeats(a, b) {
  if (!b) return true;
  if (a.updatedMs !== b.updatedMs) return a.updatedMs > b.updatedMs;
  if (a.totalTokens !== b.totalTokens) return a.totalTokens > b.totalTokens;
  if (a.readIndex !== b.readIndex) return a.readIndex < b.readIndex;
  return a.messageIndex < b.messageIndex;
}

function dedupeOpencodeDbMessagesAcrossRoots(reads) {
  if (!Array.isArray(reads) || reads.length <= 1) return reads;

  const candidates = [];
  const bestByComposite = new Map();

  for (let readIndex = 0; readIndex < reads.length; readIndex++) {
    const messages = Array.isArray(reads[readIndex]?.dbRead?.messages)
      ? reads[readIndex].dbRead.messages
      : [];
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
      const entry = messages[messageIndex];
      const sessionId = normalizePart(
        entry?.sessionID || entry?.data?.sessionID || entry?.data?.sessionId || entry?.data?.session_id,
      );
      const messageId = normalizePart(
        entry?.id || entry?.data?.id || entry?.data?.messageID || entry?.data?.messageId,
      );
      const compositeKey = sessionId && messageId ? `${sessionId}|${messageId}` : null;
      const candidate = {
        readIndex,
        messageIndex,
        entry,
        messageId,
        compositeKey,
        updatedMs: toCount(entry?.timeUpdated),
        totalTokens: messageTokenScore(entry),
      };
      candidates.push(candidate);
      if (compositeKey) {
        const prev = bestByComposite.get(compositeKey);
        if (candidateBeats(candidate, prev)) bestByComposite.set(compositeKey, candidate);
      }
    }
  }

  const survivingAfterComposite = candidates.filter(
    (c) => !c.compositeKey || bestByComposite.get(c.compositeKey) === c,
  );

  const rootsByMessageId = new Map();
  const bestByMessageId = new Map();
  for (const c of survivingAfterComposite) {
    if (!c.messageId) continue;
    let rootsSet = rootsByMessageId.get(c.messageId);
    if (!rootsSet) {
      rootsSet = new Set();
      rootsByMessageId.set(c.messageId, rootsSet);
    }
    rootsSet.add(c.readIndex);
    const prev = bestByMessageId.get(c.messageId);
    if (candidateBeats(c, prev)) bestByMessageId.set(c.messageId, c);
  }

  const keptIndexesByRead = reads.map(() => new Set());
  for (const c of survivingAfterComposite) {
    if (c.messageId && rootsByMessageId.get(c.messageId)?.size > 1) {
      if (bestByMessageId.get(c.messageId) !== c) continue;
    }
    keptIndexesByRead[c.readIndex].add(c.messageIndex);
  }

  return reads.map((read, readIndex) => {
    const messages = Array.isArray(read?.dbRead?.messages) ? read.dbRead.messages : [];
    const kept = keptIndexesByRead[readIndex];
    const filtered = messages.filter((_entry, idx) => kept.has(idx));
    return {
      ...read,
      dbRead: {
        ...read.dbRead,
        messages: filtered,
      },
    };
  });
}

module.exports = {
  resolveOrcaAppDataDir,
  resolveOrcaOpencodeParent,
  discoverOrcaOpencodeRoots,
  parseOpencodeHomesEnv,
  resolveOpencodeNativeRoots,
  resolveOpencodeDbCursorKey,
  dedupeOpencodeDbMessagesAcrossRoots,
};
