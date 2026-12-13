"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const INTERNATIONAL = {
  name: "Qoder",
  api: "https://openapi.qoder.sh",
  envPrefix: "QODER",
  directory: ".qoder",
};

function qoderCliAuthRoot({ home = os.homedir(), env = process.env } = {}, edition = INTERNATIONAL) {
  const configDir = env[`${edition.envPrefix}_CONFIG_DIR`];
  return typeof configDir === "string" && configDir.trim()
    ? path.resolve(configDir.trim())
    : path.join(home, edition.directory);
}

async function qoderCliAuthUserPresence(options = {}, edition = INTERNATIONAL) {
  try {
    await fs.access(path.join(qoderCliAuthRoot(options, edition), ".auth", "user"));
    return "present";
  } catch (error) {
    if (error && error.code === "ENOENT") return "absent";
    return "unresolved";
  }
}

async function qoderCliAuthUserExists(options = {}, edition = INTERNATIONAL) {
  return (await qoderCliAuthUserPresence(options, edition)) === "present";
}

function unresolvedCliCredentialsError() {
  const error = new Error("Qoder CLI credentials could not be read.");
  error.code = "QODER_CREDENTIALS_UNRESOLVED";
  return error;
}

async function readQoderCliCredentials({ home = os.homedir(), env = process.env } = {}, edition = INTERNATIONAL) {
  const root = qoderCliAuthRoot({ home, env }, edition);
  const userPresence = await qoderCliAuthUserPresence({ home, env }, edition);
  if (userPresence === "unresolved") throw unresolvedCliCredentialsError();
  const userExists = userPresence === "present";
  try {
    const [encrypted, machineId] = await Promise.all([
      fs.readFile(path.join(root, ".auth", "user"), "utf8"),
      fs.readFile(path.join(root, ".auth", "machine_id"), "utf8"),
    ]);
    // Verified against the official CLI 1.1.68 WASM credential-storage codec.
    const key = Buffer.from(machineId.trim().slice(0, 16), "utf8");
    if (key.length !== 16) throw unresolvedCliCredentialsError();
    const decipher = crypto.createDecipheriv("aes-128-cbc", key, key);
    const user = JSON.parse(Buffer.concat([
      decipher.update(Buffer.from(encrypted.trim(), "base64")),
      decipher.final(),
    ]).toString("utf8"));
    const token = user.security_oauth_token || user.access_token;
    if (typeof token !== "string" || !token.trim()) throw unresolvedCliCredentialsError();
    const userId = cliIdentityString(user.id)
      || cliIdentityString(user.user_id)
      || cliIdentityString(user.userId)
      || cliIdentityString(user.accountId)
      || cliIdentityString(user.uid)
      || null;
    const organizationId = cliIdentityString(user.organization_id)
      || cliIdentityString(user.organizationId)
      || cliIdentityString(user.orgId)
      || cliIdentityString(user.org_id)
      || null;
    return { token, organizationId: organizationId || null, userId };
  } catch (error) {
    if (error && error.code === "QODER_CREDENTIALS_UNRESOLVED") throw error;
    // Only a confirmed missing user file is a signed-out account.
    // Permission and other I/O failures stay unresolved.
    if (error && error.code === "ENOENT" && !userExists) return null;
    throw unresolvedCliCredentialsError();
  }
}

function authError(name) {
  const error = new Error(`${name} login expired. Sign in to ${name} CLI again.`);
  error.code = "AUTH_EXPIRED";
  return error;
}

const DEFAULT_CLI_ATTEMPT_TIMEOUT_MS = 8_000;

async function request(edition, endpoint, options, fetchImpl, { tokenExchange = false, timeoutMs = DEFAULT_CLI_ATTEMPT_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await fetchImpl(edition.api + endpoint, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
    });
  } catch (_error) {
    throw new Error(`${edition.name} usage request failed.`);
  }
  if (response.status === 401 || response.status === 403 || (tokenExchange && response.status === 400)) {
    throw authError(edition.name);
  }
  if (!response.ok) throw new Error(`${edition.name} API returned HTTP ${response.status}.`);
  try {
    return await response.json();
  } catch (_error) {
    throw new Error(`${edition.name} API returned invalid JSON.`);
  }
}

function cliIdentityString(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? value.trim() : "";
}

function cliUserIdFrom(value) {
  if (!value || typeof value !== "object") return "";
  return cliIdentityString(value.user_id)
    || cliIdentityString(value.userId)
    || cliIdentityString(value.id)
    || cliIdentityString(value.accountId)
    || cliIdentityString(value.uid);
}

function cliOrganizationIdFrom(value) {
  if (!value || typeof value !== "object") return "";
  const containers = [value, value.data, value.totalQuota, value.total_quota];
  for (const container of containers) {
    if (!container || typeof container !== "object") continue;
    for (const key of ["organization_id", "organizationId", "orgId", "org_id"]) {
      const id = cliIdentityString(container[key]);
      if (id) return id;
    }
  }
  return "";
}

function normalizeQoderCliUsage(response, normalizeRpcUsage, edition = INTERNATIONAL) {
  const usage = response?.displayMode === "qoder" ? response.qoderUsage : response;
  const userId = cliUserIdFrom(response) || cliUserIdFrom(usage) || cliUserIdFrom(response?.data);
  const result = normalizeRpcUsage({
    userType: usage?.userType ?? usage?.user_type,
    expiresAt: usage?.expiresAt ?? usage?.expires_at,
    isQuotaExceeded: usage?.isQuotaExceeded ?? usage?.is_quota_exceeded,
    userQuota: usage?.userQuota ?? usage?.user_quota,
    addOnQuota: usage?.addOnQuota ?? usage?.add_on_quota,
    orgResourcePackage: usage?.orgResourcePackage ?? usage?.org_resource_package,
    ...(userId ? { user_id: userId, userId } : {}),
  });
  if (!result) throw new Error(`${edition.name} usage response is missing the plan quota.`);
  result.source = "cli-api";
  const organizationId = cliOrganizationIdFrom(response) || cliOrganizationIdFrom(usage);
  if (organizationId) result.organization_id = organizationId;
  const personalPlan = typeof result.plan_label === "string"
    && result.plan_label.startsWith("personal")
    && !(typeof result.organization_id === "string" && result.organization_id.trim());
  if (userId) result.user_id = userId;
  if (userId && personalPlan) result.personal_owner = `__personal__:${userId}`;
  return result;
}

function personalAccessTokenKeysForEdition(edition) {
  if (edition?.envPrefix === "QODERCN") {
    return ["QODERCN_PERSONAL_ACCESS_TOKEN", "QODER_CN_PERSONAL_ACCESS_TOKEN"];
  }
  return [`${edition.envPrefix}_PERSONAL_ACCESS_TOKEN`];
}

function resolvePersonalAccessToken(env, edition) {
  for (const key of personalAccessTokenKeysForEdition(edition)) {
    const value = typeof env?.[key] === "string" ? env[key].trim() : "";
    if (value) return value;
  }
  return "";
}

async function fetchQoderCliLimits({
  home = os.homedir(),
  env = process.env,
  fetchImpl = fetch,
  normalizeRpcUsage,
  timeoutMs = DEFAULT_CLI_ATTEMPT_TIMEOUT_MS,
  preloadedCredentials,
  preloadedPat,
} = {}, edition = INTERNATIONAL) {
  const deadlineMs = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_CLI_ATTEMPT_TIMEOUT_MS);
  const remainingMs = () => Math.max(1, deadlineMs - Date.now());
  const pat = preloadedPat !== undefined
    ? (typeof preloadedPat === "string" ? preloadedPat.trim() : "")
    : resolvePersonalAccessToken(env, edition);
  let credentials;
  if (pat) {
    const exchanged = await request(edition, "/api/v1/jobToken/exchange", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ personal_token: pat }),
    }, fetchImpl, { tokenExchange: true, timeoutMs: remainingMs() });
    const token = exchanged?.token || exchanged?.device_token || exchanged?.access_token;
    if (typeof token !== "string" || !token.trim()) throw authError(edition.name);
    credentials = { token };
  } else if (preloadedCredentials !== undefined) {
    credentials = preloadedCredentials;
  } else {
    try {
      credentials = await readQoderCliCredentials({ home, env }, edition);
    } catch (error) {
      if (error && error.code === "QODER_CREDENTIALS_UNRESOLVED") return null;
      throw error;
    }
  }
  if (!credentials) return null;
  const organizationId = typeof credentials.organizationId === "string" && credentials.organizationId.trim()
    ? credentials.organizationId.trim()
    : "";
  try {
    const endpoint = organizationId ? "/sash/api/v2/me/usage" : "/api/v2/quota/usage";
    const response = await request(edition, endpoint, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${credentials.token}` },
    }, fetchImpl, { timeoutMs: remainingMs() });
    const result = normalizeQoderCliUsage(response, normalizeRpcUsage, edition);
    // A personal plan must not inherit the organization id from disk
    // credentials if the account changed mid-request.
    const personalPlan = typeof result.plan_label === "string"
      && result.plan_label.startsWith("personal")
      && !(typeof result.organization_id === "string" && result.organization_id.trim());
    if (organizationId && !personalPlan && !result.organization_id) result.organization_id = organizationId;
    if (personalPlan && !result.personal_owner && credentials.userId) {
      result.personal_owner = `__personal__:${credentials.userId}`;
    }
    if (!result.user_id && personalPlan && credentials.userId) {
      result.user_id = cliIdentityString(credentials.userId);
    }
    return result;
  } catch (error) {
    if (organizationId && error && typeof error === "object") error.organizationId = organizationId;
    throw error;
  }
}

module.exports = {
  DEFAULT_CLI_ATTEMPT_TIMEOUT_MS,
  qoderCliAuthRoot,
  qoderCliAuthUserExists,
  readQoderCliCredentials,
  normalizeQoderCliUsage,
  fetchQoderCliLimits,
  resolvePersonalAccessToken,
  personalAccessTokenKeysForEdition,
};
