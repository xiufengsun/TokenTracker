"use strict";

// Extra CLI logins are explicitly selected on this device. They do not join
// the default provider cache, cloud quota snapshots, or token scan roots.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const os = require("node:os");
const { writeJsonAtomicSync } = require("./atomic-json");
const { readCodexAuthBundle } = require("./subscriptions");
const { fetchCodexUsageLimits } = require("./usage-limits");
const { queryAntigravityUsage } = require("./antigravity-cli-limits");
const { fetchQoderCliLimits, readQoderCliCredentials } = require("./qoder-cli-limits");
const { fetchQoderCnCliLimits, readQoderCnCliCredentials } = require("./qoder-cn-cli-limits");
const { normalizeQoderRpcUsage } = require("./qoder-limits");

const PROVIDERS = new Set(["codex", "qoder", "qoderCn", "antigravity"]);
const WINDOWS = ["primary_window", "secondary_window", "tertiary_window", "quaternary_window", "credit_window", "spark_primary_window", "spark_secondary_window"];
const CACHE_MS = 120000;
const TIMEOUT_MS = 15000;
const PROFILE_ID = /^[0-9a-f-]{36}$/;
const hash = value => crypto.createHash("sha256").update(value).digest("hex");

class ProfileError extends Error {}

function label(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 60 || /[\x00-\x1f]/.test(value)) {
    throw new ProfileError("invalid_name");
  }
  return value.trim();
}

function directory(value, home) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || /[\x00-\x1f]/.test(raw) || /^[\\/]{2}/.test(raw)) throw new ProfileError("invalid_root");
  const full = /^~[\\/]/.test(raw) ? path.resolve(home, raw.slice(2)) : raw;
  if (!path.isAbsolute(full)) throw new ProfileError("invalid_root");
  try {
    const resolved = fs.realpathSync(full);
    if (fs.statSync(resolved).isDirectory()) return resolved;
  } catch { /* report a stable code without the path */ }
  throw new ProfileError("invalid_root");
}

// Require an existing, separate CLI home. Recheck before a cached read too:
// a removed profile or a symlink back to the main login must fail closed.
function checkAntigravityHome(root, home) {
  const cli = path.join(root, ".gemini", "antigravity-cli");
  if (root === fs.realpathSync(home) || directory(cli, home) !== cli) {
    throw new ProfileError("invalid_root");
  }
}

function jwtPayload(token) {
  if (typeof token !== "string") return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function loginIdentity(doc) {
  if (!doc || typeof doc !== "object") return "";
  const payload = jwtPayload(doc.id_token);
  const sub = typeof payload?.sub === "string" ? payload.sub.trim() : "";
  const email = typeof payload?.email === "string" ? payload.email.trim() : "";
  const project = typeof doc.project_id === "string" ? doc.project_id.trim() : "";
  const method = typeof doc.auth_method === "string" ? doc.auth_method.trim() : "";
  return [method, sub || email, project].filter(Boolean).join("\0");
}

// Hash a stable non-secret identity from the file-based login. Token refresh
// must not look like an account switch, and raw credentials never leave this
// function.
function antigravityLoginFingerprint(root) {
  const dir = path.join(root, ".gemini", "antigravity-cli");
  const unified = fs.existsSync(path.join(dir, "antigravity-oauth-token-unified-session"));
  const names = unified
    ? ["antigravity-oauth-token-unified"]
    : ["antigravity-oauth-token", "jetski-standalone-oauth-token", "antigravity-oauth-token-unified"];
  for (const name of names) {
    let raw;
    try { raw = fs.readFileSync(path.join(dir, name)); }
    catch { continue; }
    let identity = "";
    try { identity = loginIdentity(JSON.parse(raw.toString("utf8"))); }
    catch { /* opaque token file */ }
    return hash(JSON.stringify([name, identity || hash(raw)]));
  }
  return "missing";
}

function validProfile(profile) {
  return PROVIDERS.has(profile?.provider) && PROFILE_ID.test(profile.id) &&
    typeof profile.name === "string" && path.isAbsolute(profile.root);
}

function unknownProvider(profile) {
  return Boolean(profile && typeof profile === "object" && typeof profile.provider === "string" &&
    profile.provider && !PROVIDERS.has(profile.provider));
}

function publicWindow(raw) {
  if (!raw || !Number.isFinite(raw.used_percent)) return null;
  const result = {};
  for (const key of ["used_percent", "limit_window_seconds", "used_credits", "limit_credits", "remaining_credits"]) {
    if (Number.isFinite(raw[key])) result[key] = raw[key];
  }
  if (Number.isFinite(raw.reset_at)) result.reset_at = raw.reset_at;
  else if (typeof raw.reset_at === "string" && Number.isFinite(Date.parse(raw.reset_at))) {
    result.reset_at = new Date(raw.reset_at).toISOString();
  }
  if (["credits", "calls"].includes(raw.unit)) result.unit = raw.unit;
  return result;
}

function createLimitProfiles({ trackerDir, home = os.homedir(), fetchImpl = fetch, now = Date.now,
  env: hostEnv = process.env, commandRunner,
  readCodex = readCodexAuthBundle, readQoder = readQoderCliCredentials, readQoderCn = readQoderCnCliCredentials } = {}) {
  const file = path.join(trackerDir, "limit-profiles.json");
  // Keep Antigravity rows out of the shared registry so a previous reader
  // that rejects unknown providers can still load Codex and Qoder profiles.
  const antigravityFile = path.join(trackerDir, "limit-profiles-antigravity.json");
  const cache = new Map();
  const inFlight = new Map();

  function readList(filePath) {
    try {
      const list = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!Array.isArray(list)) throw new Error("Invalid profiles");
      return list;
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  function partition(list) {
    const known = [];
    const unknown = [];
    for (const profile of list) {
      if (unknownProvider(profile)) {
        unknown.push(profile);
        continue;
      }
      if (!validProfile(profile)) throw new Error("Invalid profiles");
      known.push(profile);
    }
    return { known, unknown };
  }

  // A damaged sidecar must not hide the shared registry, and it stays on disk
  // until an Antigravity write can replace it so no profile is silently lost.
  function readSidecar() {
    try {
      return { list: partition(readList(antigravityFile)).known.filter(profile => profile.provider === "antigravity"), damaged: false };
    } catch {
      return { list: [], damaged: true };
    }
  }

  function loadState() {
    const main = partition(readList(file));
    const sidecar = readSidecar();
    const migrated = main.known.filter(profile => profile.provider === "antigravity");
    let mainKnown = main.known.filter(profile => profile.provider !== "antigravity");
    let antigravity = sidecar.list;
    let damaged = sidecar.damaged;
    if (migrated.length) {
      if (damaged) {
        mainKnown = main.known;
      } else {
        const merged = [...antigravity];
        for (const profile of migrated) {
          if (!merged.some(existing => existing.id === profile.id)) merged.push(profile);
        }
        try {
          // Save migrated rows to the sidecar before removing them from the shared registry.
          writeJsonAtomicSync(antigravityFile, merged);
        } catch {
          damaged = true;
        }
        if (damaged) {
          mainKnown = main.known;
        } else {
          antigravity = merged;
          try { writeJsonAtomicSync(file, [...mainKnown, ...main.unknown]); }
          catch { /* rows stay in the sidecar; the next load retries the registry cleanup */ }
        }
      }
    }
    const profiles = [];
    const seen = new Set();
    for (const profile of [...mainKnown, ...antigravity]) {
      if (seen.has(profile.id)) continue;
      seen.add(profile.id);
      profiles.push(profile);
    }
    return { profiles, unknown: main.unknown, mainKnown, antigravity, damaged };
  }

  function load() {
    return loadState().profiles;
  }

  const historyFile = id => path.join(trackerDir, "limit-history", id + ".json");
  const metadata = ({ id, provider, name }) => ({ id, provider, name });
  function change(action, input) {
    const state = loadState();
    const list = state.profiles;
    let provider;
    if (action === "add") {
      if (!PROVIDERS.has(input.provider) || list.length >= 20) throw new ProfileError("invalid_provider");
      const root = directory(input.root, home);
      if (input.provider === "antigravity") {
        checkAntigravityHome(root, home);
        if (state.damaged) throw new ProfileError("profiles_unavailable");
      }
      if (list.some(p => p.root === root && p.provider === input.provider)) throw new ProfileError("duplicate");
      provider = input.provider;
      list.push({ id: crypto.randomUUID(), provider, name: label(input.name), root });
    } else {
      const i = list.findIndex(p => p.id === input.id);
      if (i < 0) throw new ProfileError("not_found");
      if (!["remove", "rename"].includes(action)) throw new ProfileError("invalid_action");
      provider = list[i].provider;
      if (provider === "antigravity" && state.damaged) throw new ProfileError("profiles_unavailable");
      if (action === "remove") {
        list.splice(i, 1);
        cache.delete(input.id);
        fs.rmSync(historyFile(input.id), { force: true });
      } else list[i].name = label(input.name);
    }
    if (provider === "antigravity") {
      writeJsonAtomicSync(antigravityFile, list.filter(profile => profile.provider === "antigravity"));
    } else {
      const mainIds = new Set(state.mainKnown.map(profile => profile.id));
      // Rows still in the shared registry (such as when the sidecar could not be
      // read) must stay there when only another provider changes.
      writeJsonAtomicSync(file, [
        ...list.filter(profile => profile.provider !== "antigravity" || mainIds.has(profile.id)),
        ...state.unknown,
      ]);
    }
    return list.map(metadata);
  }

  function recordHistory(id, account, data) {
    const file = historyFile(id);
    let history = {};
    try { history = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const samples = history[account] || [];
    const { primary_window: plan, tertiary_window: addon, fetched_at } = data;
    const point = { fetched_at, plan, addon };
    const previous = samples.at(-1);
    if (!previous || JSON.stringify([previous.plan, previous.addon]) !== JSON.stringify([plan, addon])) {
      samples.push(point);
      history[account] = samples.slice(-720);
      writeJsonAtomicSync(file, history);
    }
    return samples.slice(-90);
  }

  async function read(profile, force) {
    const { id, provider, root } = profile;
    if (provider === "antigravity") {
      if (hostEnv.TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA === "1") return { status: "disabled" };
      checkAntigravityHome(root, home);
      const key = hash(JSON.stringify([root, antigravityLoginFingerprint(root)]));
      return cachedRead(id, key, force, async () => {
        const result = await queryAntigravityUsage({
          home, profileHome: root, env: hostEnv, commandRunner, forceRefresh: force, now,
        });
        if (result.status === "empty") return { status: "invalid_response" };
        if (result.status !== "ok") return { status: result.status };
        return { status: "ok", fetched_at: new Date(result.observedAtMs).toISOString(), ...result.windows };
      });
    }

    const codex = provider === "codex";
    const cn = provider === "qoderCn";
    const readAuth = codex ? readCodex : cn ? readQoderCn : readQoder;
    const env = { [codex ? "CODEX_HOME" : cn ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR"]: root };
    const auth = await readAuth({ home, env });
    if (!auth) return { status: "signin" };
    const key = hash(JSON.stringify([root, auth.accountId || auth.userId, auth.organizationId,
      auth.accessToken || auth.token]));
    return cachedRead(id, key, force, async isCurrent => {
      // Only the selected CLI's existing access token is used. Do not invoke
      // refresh, write auth.json, or inherit a PAT from the host environment.
      const raw = codex ? await fetchCodexUsageLimits(auth.accessToken, {
        accountId: auth.accountId, providerTimeoutMs: TIMEOUT_MS, includeResetBank: false,
        fetchImpl: (url, options) => fetchImpl(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) }),
      }) : await (cn ? fetchQoderCnCliLimits : fetchQoderCliLimits)({
        home, env, preloadedCredentials: auth, preloadedPat: "", normalizeRpcUsage: normalizeQoderRpcUsage,
        timeoutMs: TIMEOUT_MS, fetchImpl,
      });
      if ([401, 403].includes(raw?.upstream_status)) return { status: "signin" };
      const plan = raw?.plan_type || raw?.plan_label || auth.planType;
      const data = { status: "ok", fetched_at: new Date(now()).toISOString(),
        plan_label: typeof plan === "string" && /^[\w .+-]{1,48}$/.test(plan) ? plan : null };
      for (const field of WINDOWS) {
        const window = publicWindow(raw?.[field]);
        if (window) data[field] = window;
      }
      if (!WINDOWS.some(field => data[field])) return { status: "unavailable" };
      if (!codex) {
        const user = raw.user_id || auth.userId;
        const org = raw.organization_id || auth.organizationId;
        if (raw.user_id && auth.userId && raw.user_id !== auth.userId) return { status: "signin" };
        // Never combine unidentifiable logins, plans, or organization pools.
        if (user && (!raw.organization_quota || org) && isCurrent()) {
          data.history = recordHistory(id, hash(JSON.stringify([root, user, org, raw.organization_quota])), data);
        }
      }
      return data;
    });
  }

  function cachedRead(id, key, force, fetchData) {
    const cached = cache.get(id);
    if (!force && cached?.key === key && now() < cached.until) return cached.data;
    if (inFlight.get(id)?.key === key) return inFlight.get(id).promise;
    const request = { key };
    inFlight.set(id, request);
    const isCurrent = () => inFlight.get(id) === request && load().some(p => p.id === id);
    request.promise = (async () => {
      const data = await fetchData(isCurrent);
      if (data.status !== "ok") return data;
      if (!isCurrent()) return { status: "unavailable" };
      const resets = WINDOWS.map(field => data[field]?.reset_at)
        .map(value => typeof value === "number" ? value * 1000 : Date.parse(value)).filter(Number.isFinite);
      cache.set(id, { key, data, until: Math.min(now() + CACHE_MS, ...resets) });
      return data;
    })().finally(() => { if (inFlight.get(id) === request) inFlight.delete(id); });
    return request.promise;
  }

  return {
    list: () => load().map(metadata),
    change,
    async refresh(id, force = false) {
      const profile = load().find(p => p.id === id);
      if (!profile) throw new ProfileError("not_found");
      try {
        const data = await read(profile, force);
        if (data.status !== "ok") cache.delete(id);
        return data;
      } catch (error) {
        cache.delete(id);
        return { status: error.code === "AUTH_EXPIRED" ? "signin" : "unavailable" };
      }
    },
  };
}

module.exports = { createLimitProfiles, ProfileError };
