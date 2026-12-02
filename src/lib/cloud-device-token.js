const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  CLOUDFLARE_API_URL,
  dataBaseUrlFor,
  resolveRuntimeConfig,
  normalizeInstanceBaseUrl,
} = require("./runtime-config");

// The uploader holds sync.lock through binding, throttle checks and drain.
// Older CLI credentials lack a user_id. Only that exact token can resume
// its cursor, and a later account binding must replay from zero.
function bindCloudUploadOwner(trackerDir, ownerId, baseUrl, { deviceToken, resetNote = "reset_after_upload_owner_change" } = {}) {
  const ownerPath = path.join(trackerDir, "cloud-upload-owner.json");
  let previous;
  try { previous = JSON.parse(fs.readFileSync(ownerPath, "utf8")); } catch { /* unbound */ }
  const officialPrimary = normalizeInstanceBaseUrl(baseUrl) === CLOUDFLARE_API_URL;
  if (officialPrimary) baseUrl = CLOUDFLARE_API_URL;
  const namedOwner = typeof ownerId === "string" && ownerId.trim() !== "";
  if (!namedOwner && typeof previous?.ownerId === "string" && previous.ownerId.trim()) {
    throw new Error("The upload cursor belongs to a signed-in account. Run tokentracker device-login to identify this token's owner.");
  }
  const binding = namedOwner ? { ownerId, baseUrl }
    : { tokenHash: crypto.createHash("sha256").update(deviceToken).digest("hex"), baseUrl };
  const sameOwner = namedOwner ? previous?.ownerId === ownerId
    : !previous?.ownerId && previous?.tokenHash === binding.tokenHash;
  if (sameOwner && previous.baseUrl === baseUrl) return binding;
  // The official primary serves the restored data for this same account.
  // A missing binding, owner change, rollback or custom instance must replay.
  // A pre-binding standalone CLI could advance this cursor as another user
  // without changing the owner file. Its cursor and cooldown carry no user
  // or token identity, so that history is indistinguishable from this owner's.
  const sameOfficialAccount = namedOwner && sameOwner && officialPrimary &&
    typeof previous.baseUrl === "string" && dataBaseUrlFor(previous.baseUrl) === baseUrl;
  if (!sameOfficialAccount) {
    fs.writeFileSync(path.join(trackerDir, "queue.state.json"), JSON.stringify({
      offset: 0, updatedAt: new Date().toISOString(), note: resetNote,
    }), { mode: 0o600 });
    try { fs.unlinkSync(path.join(trackerDir, "upload.throttle.json")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  fs.writeFileSync(ownerPath, JSON.stringify(binding), { mode: 0o600 });
  return binding;
}

function validBinding(binding) {
  return ["userId", "baseUrl", "machineId"].every(
    (key) => typeof binding?.[key] === "string" && binding[key].length > 0,
  );
}

function readCloudDeviceTokenEntry(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!fs.fstatSync(fd).isFile()) return null;
    fs.fchmodSync(fd, 0o600);
    const data = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (data?.version === 1 && validBinding(data) && typeof data.token === "string" && data.token) {
      return {
        version: 1,
        userId: data.userId,
        baseUrl: data.baseUrl,
        machineId: data.machineId,
        token: data.token,
      };
    }
  } catch { /* missing or invalid cache requires ordinary issuance */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return null;
}

// A successful auth refresh supplies the binding. This file never imports a
// CLI config token, whose owner may belong to another signed-in account.
function createCloudDeviceTokenStore(filePath) {
  let loaded = false;
  let entry = null;

  function load() {
    if (loaded) return entry;
    loaded = true;
    entry = readCloudDeviceTokenEntry(filePath);
    return entry;
  }

  function clear(binding) {
    if (binding && (!validBinding(binding) || ["userId", "baseUrl", "machineId"].some((key) => load()?.[key] !== binding[key]))) return;
    loaded = true;
    entry = null;
    try { fs.unlinkSync(filePath); } catch { /* cache may not exist */ }
  }

  return {
    get(binding) {
      if (!validBinding(binding)) return null;
      const value = load();
      if (!value) return null;
      if (value.userId !== binding.userId) {
        clear();
        return null;
      }
      return value.baseUrl === binding.baseUrl && value.machineId === binding.machineId ? value.token : null;
    },
    set(binding, token) {
      if (!validBinding(binding) || typeof token !== "string" || !token) return false;
      const value = { version: 1, userId: binding.userId, baseUrl: binding.baseUrl, machineId: binding.machineId, token };
      if (JSON.stringify(load()) === JSON.stringify(value)) return true;
      loaded = true;
      entry = value;
      const tmp = `${filePath}.tmp.${crypto.randomUUID()}`;
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(value) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
        fs.renameSync(tmp, filePath);
        return true;
      } catch {
        try { fs.unlinkSync(tmp); } catch { /* no temporary file to remove */ }
        return false;
      }
    },
    invalidate(token) {
      if (typeof token === "string" && token && load()?.token === token) clear();
    },
    clear,
  };
}

/**
 * Presence for status/doctor/diagnostics — same stores upload uses.
 * Prefer config/env/cli (resolveRuntimeConfig); else cloud-device-token.json
 * when baseUrl (+ machineId when known) match. Never clears the store.
 */
function resolveDeviceTokenPresence({
  trackerDir,
  config = {},
  runtime = null,
  env = process.env,
} = {}) {
  const resolved = runtime || resolveRuntimeConfig({ config, env });
  if (typeof resolved?.deviceToken === "string" && resolved.deviceToken.trim()) {
    return {
      set: true,
      source: resolved.sources?.deviceToken || "config",
    };
  }

  if (!trackerDir || typeof trackerDir !== "string") {
    return { set: false, source: null };
  }

  const entry = readCloudDeviceTokenEntry(path.join(trackerDir, "cloud-device-token.json"));
  if (!entry) return { set: false, source: null };

  const expectedBase =
    normalizeInstanceBaseUrl(resolved?.baseUrl) ||
    (typeof resolved?.baseUrl === "string" ? resolved.baseUrl.trim() : "") ||
    normalizeInstanceBaseUrl(config.baseUrl) ||
    (typeof config.baseUrl === "string" ? config.baseUrl.trim() : "");
  const migratedFromBase =
    normalizeInstanceBaseUrl(resolved?.sessionMigrationFrom) ||
    (typeof resolved?.sessionMigrationFrom === "string"
      ? resolved.sessionMigrationFrom.trim()
      : "");
  const acceptedBases = [expectedBase, migratedFromBase].filter(Boolean);
  if (acceptedBases.length > 0 && !acceptedBases.includes(entry.baseUrl)) {
    return { set: false, source: null };
  }

  const expectedMachine =
    typeof config.machineId === "string" && config.machineId.trim()
      ? config.machineId.trim()
      : null;
  if (expectedMachine && entry.machineId !== expectedMachine) {
    return { set: false, source: null };
  }

  return { set: true, source: "cloud-device-token" };
}

module.exports = {
  bindCloudUploadOwner,
  createCloudDeviceTokenStore,
  resolveDeviceTokenPresence,
  readCloudDeviceTokenEntry,
};
