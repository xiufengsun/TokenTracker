const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const { readJson } = require("./fs");
const { readCursorConnection, normalizeCursorSubject } = require("./cursor-login");
const { readSqliteFirstValue } = require("./sqlite-reader");

// ── Path resolution ──

function resolveCursorPaths({ home, platform = process.platform, env = process.env } = {}) {
  const h = home || os.homedir();
  const pathForPlatform = platform === "win32" ? path.win32 : path.posix;
  let appDir;
  if (platform === "darwin") {
    appDir = pathForPlatform.join(h, "Library", "Application Support", "Cursor");
  } else if (platform === "win32") {
    const appData =
      ((!home || h === os.homedir() || env !== process.env) &&
        typeof env.APPDATA === "string" && env.APPDATA.trim()) ||
      pathForPlatform.join(h, "AppData", "Roaming");
    appDir = pathForPlatform.join(appData, "Cursor");
  } else {
    const xdg =
      (typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim()) ||
      pathForPlatform.join(h, ".config");
    appDir = pathForPlatform.join(xdg, "Cursor");
  }
  // Grok Build Desktop still uses the Cursor profile. Prefer that profile
  // while present; a renamed install may have its own profile instead.
  const renamed = pathForPlatform.join(pathForPlatform.dirname(appDir), "Grok Build");
  const stateDb = (dir) => pathForPlatform.join(dir, "User", "globalStorage", "state.vscdb");
  if (!fs.existsSync(stateDb(appDir)) && fs.existsSync(stateDb(renamed))) appDir = renamed;
  return {
    appDir,
    stateDbPath: stateDb(appDir),
    cliConfigPath: pathForPlatform.join(h, ".cursor", "cli-config.json"),
  };
}

function isCursorInstalled({ home, platform, env, trackerDir } = {}) {
  if (readCursorConnection({ home, trackerDir }).status !== "disconnected") return true;
  const { appDir } = resolveCursorPaths({ home, platform, env });
  try {
    if (fs.statSync(appDir).isDirectory()) return true;
  } catch {
    // Fall through: a Grok Build login can outlive the Cursor profile.
  }
  // Initial compatibility: Cursor the product now signs in through Grok Build,
  // and a readable Grok Cursor session is enough to collect account usage.
  return Boolean(readGrokCursorSessionAuth({ home, env }));
}

// ── Auth token extraction ──

const CURSOR_ACCESS_TOKEN_SQL =
  "SELECT value FROM ItemTable WHERE key = 'cursorAuth/accessToken';";

function cursorDebugLog(message, env = process.env) {
  const dbg = String((env && env.TOKENTRACKER_DEBUG) || "").toLowerCase();
  if (dbg === "1" || dbg === "true") {
    process.stderr.write(`[cursor] ${message}\n`);
  }
}

function readCursorAccessTokenFromStateDb(stateDbPath, deps = {}) {
  return readSqliteFirstValue(stateDbPath, CURSOR_ACCESS_TOKEN_SQL, "value", {
    execFileSync: deps.execFileSync,
    requireFn: deps.requireFn,
    env: deps.env,
    stderr: deps.stderr,
    label: "Cursor",
    timeout: 5000,
    maxBuffer: 1024 * 1024,
  });
}

/**
 * Prefer TokenTracker's browser connection, then Cursor's plaintext local login.
 * Returns { cookie, userId } or null on failure.
 *
 * Cookie format: WorkosCursorSessionToken=<userId>%3A%3A<jwt>
 * - JWT from state.vscdb → ItemTable → cursorAuth/accessToken
 * - userId from cli-config.json → authInfo.authId
 *   - native Cursor email/password: "auth0|user_XXXXX"        → "user_XXXXX"
 *   - Google sign-in via WorkOS:    "google-oauth2|<numeric>" → kept verbatim
 *   - other WorkOS subjects:        "github|…", "oidc|…"      → kept verbatim
 */
function extractCursorSessionToken({ home, platform, env, deps, trackerDir } = {}) {
  const auth = extractCursorAuth({ home, platform, env, deps, trackerDir });
  if (!auth) return null;
  return { cookie: auth.cookie, userId: auth.userId };
}

/**
 * Extract the Cursor web session and API bearer token from Cursor's own local
 * login state or an explicit TokenTracker browser connection. The raw access token is needed for Cursor's first-party Connect
 * RPCs, while callers that only need the web cookie should continue using
 * extractCursorSessionToken so the token is not propagated unnecessarily.
 */
function cursorAuthFromJwt(jwt, cliConfigPath) {
  // Encrypted Cursor Safe Storage values must not be treated as JWTs and must
  // never trigger OS keychain decryption (see #1029 revert / #1043).
  if (!jwt || jwt.length < 10 || String(jwt).startsWith("cursor-safe-storage:")) return null;
  let userId = cliConfigPath ? extractUserIdFromCliConfig(cliConfigPath) : null;
  if (!userId) userId = extractUserIdFromJwt(jwt);
  if (!userId) return null;
  return {
    cookie: `WorkosCursorSessionToken=${userId}%3A%3A${jwt}`,
    userId,
    accessToken: jwt,
  };
}

function resolveGrokHomeForCursorAuth({ home, env = process.env } = {}) {
  const resolvedEnv = env || process.env;
  if (typeof resolvedEnv.TOKENTRACKER_GROK_HOME === "string" && resolvedEnv.TOKENTRACKER_GROK_HOME.trim()) {
    return path.resolve(resolvedEnv.TOKENTRACKER_GROK_HOME.trim());
  }
  if (typeof resolvedEnv.GROK_HOME === "string" && resolvedEnv.GROK_HOME.trim()) {
    return path.resolve(resolvedEnv.GROK_HOME.trim());
  }
  return path.join(home || os.homedir(), ".grok");
}

// Grok Build stores the Cursor web session in auth.json after the products
// merged. Read only the session JWT; never copy email, refresh tokens, or
// other account-holder fields.
function readGrokCursorSessionAuth({ home, env } = {}) {
  const authPath = path.join(resolveGrokHomeForCursorAuth({ home, env }), "auth.json");
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(authPath, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const entry = parsed["cursor::session"];
  const key = entry && typeof entry === "object" && typeof entry.key === "string" ? entry.key.trim() : "";
  const auth = cursorAuthFromJwt(key, null);
  return auth ? { ...auth, source: "grok" } : null;
}

function extractCursorAuth({ home, platform, env, deps, trackerDir } = {}) {
  const connection = readCursorConnection({ home, trackerDir });
  if (connection.status !== "disconnected") return connection.auth || null;
  const { stateDbPath, cliConfigPath } = resolveCursorPaths({ home, platform, env });

  // Compatibility period: Grok Build is the current login. A readable Cursor
  // desktop token remains a supplement when Grok Build has no session.
  // Encrypted Safe Storage values are never decrypted.
  const grokAuth = readGrokCursorSessionAuth({ home, env: deps?.env || env });
  if (grokAuth) return grokAuth;
  if (fs.existsSync(stateDbPath)) {
    const jwt = readCursorAccessTokenFromStateDb(stateDbPath, deps);
    const auth = cursorAuthFromJwt(jwt, cliConfigPath);
    if (auth) return auth;
  } else {
    cursorDebugLog(`Cursor state DB not found at ${stateDbPath}`, deps?.env || env);
  }
  return null;
}

function extractUserIdFromCliConfig(configPath) {
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return normalizeCursorSubject(config?.authInfo?.authId || "");
  } catch {
    return null;
  }
}

function extractUserIdFromJwt(jwt) {
  try {
    const parts = jwt.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    return normalizeCursorSubject(payload.sub || "");
  } catch {
    return null;
  }
}

// ── API client ──

const CURSOR_CSV_URL = "https://cursor.com/api/dashboard/export-usage-events-csv?strategy=tokens";
const CURSOR_SUMMARY_URL = "https://cursor.com/api/usage-summary";
const CURSOR_RPC_ORIGIN = "https://api2.cursor.sh";
const CURSOR_SAND_ACCESS_URL = `${CURSOR_RPC_ORIGIN}/aiserver.v1.DashboardService/GetSandAccessStatus`;
const CURSOR_SAND_USAGE_URL = `${CURSOR_RPC_ORIGIN}/aiserver.v1.DashboardService/GetSandUsageStatus`;
const CURSOR_RPC_MAX_RESPONSE_BYTES = 64 * 1024;
const CURSOR_SOURCE_SCOPE = "account";

function isCursorFetchTimeout(err) {
  return Boolean(err && (err.name === "TimeoutError" || err.name === "AbortError"));
}

function remapCursorFetchTimeout(err) {
  if (isCursorFetchTimeout(err)) {
    throw new Error("Cursor API request timed out");
  }
  throw err;
}

const CURSOR_REDIRECT_HOSTS = new Set(["cursor.com", "www.cursor.com"]);

/**
 * Resolve a redirect `Location` before the session cookie is forwarded to it.
 *
 * The header is attacker-influenced in principle, and the next hop carries the
 * Cursor session cookie, so an off-origin redirect would disclose it. Resolving
 * against the request URL also handles a relative Location, which bare
 * `fetch(location)` would reject.
 */
function resolveCursorRedirect(location, baseUrl) {
  let url;
  try {
    url = new URL(location, baseUrl);
  } catch {
    throw new Error("Cursor API redirect to an untrusted origin");
  }
  if (url.protocol !== "https:" || !CURSOR_REDIRECT_HOSTS.has(url.hostname)) {
    throw new Error("Cursor API redirect to an untrusted origin");
  }
  return url.toString();
}

// Full-history exports can keep delivering rows for several minutes. Stop
// a stalled transfer after the usual timeout, never accept a partial CSV,
// and keep an absolute ceiling on a sync that holds the local writer lock.
function csvTransfer(timeoutMs) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const idle = setTimeout(abort, timeoutMs);
  const deadline = setTimeout(abort, 10 * 60_000);
  idle.unref();
  deadline.unref();
  return {
    signal: controller.signal,
    async read(res) {
      if (!res.body?.[Symbol.asyncIterator]) return res.text();
      const decoder = new TextDecoder();
      const parts = [];
      for await (const chunk of res.body) {
        controller.signal.throwIfAborted();
        if (!chunk.length) continue;
        idle.refresh();
        parts.push(decoder.decode(chunk, { stream: true }));
      }
      controller.signal.throwIfAborted();
      parts.push(decoder.decode());
      return parts.join("");
    },
    close() { clearTimeout(idle); clearTimeout(deadline); },
  };
}

function fetchCursorUsageCsv({ cookie, timeoutMs = 90000, fetchImpl = fetch, sinceMs, untilMs }) {
  const transfer = csvTransfer(timeoutMs);
  const url = new URL(CURSOR_CSV_URL);
  if (Number.isSafeInteger(sinceMs) && Number.isSafeInteger(untilMs) && sinceMs < untilMs) {
    url.searchParams.set("startDate", String(sinceMs));
    url.searchParams.set("endDate", String(untilMs));
  }
  return fetchImpl(url.toString(), {
    method: "GET",
    headers: {
      Accept: "*/*",
      Cookie: cookie,
      Referer: "https://www.cursor.com/settings",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    },
    redirect: "manual",
    signal: transfer.signal,
  }).then(async (res) => {
    if (res.status === 401 || res.status === 403) {
      const err = new Error("Cursor session expired — re-login in Cursor to refresh");
      err.code = "AUTH_EXPIRED";
      throw err;
    }
    if (res.status === 308 || res.status === 301 || res.status === 302) {
      // Follow redirect once. Keep this hop on redirect:"manual" so the
      // Location + Cookie are forwarded explicitly (cursor.com → www.cursor.com).
      const location = res.headers.get("location");
      if (!location) throw new Error("Cursor API redirect without Location header");
      const target = resolveCursorRedirect(location, CURSOR_CSV_URL);
      return fetchUrlRaw({ urlStr: target, cookie, timeoutMs, fetchImpl });
    }
    if (res.status !== 200) {
      throw new Error(`Cursor API returned ${res.status}`);
    }
    return transfer.read(res);
  }).catch(remapCursorFetchTimeout).finally(transfer.close);
}

/**
 * Fetch Cursor usage summary JSON.
 * Returns parsed JSON body or throws on error.
 */
function fetchCursorUsageSummary({ cookie, timeoutMs = 30000, fetchImpl = fetch }) {
  return fetchImpl(CURSOR_SUMMARY_URL, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Cookie: cookie,
      Referer: "https://www.cursor.com/settings",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  }).then(async (res) => {
    if (res.status === 401 || res.status === 403) {
      const error = new Error("Cursor session expired — re-login in Cursor to refresh");
      error.code = "AUTH_EXPIRED";
      throw error;
    }
    if (!res.ok) {
      throw new Error(`Cursor API returned ${res.status}`);
    }
    return res.json();
  });
}

function isCursorGrokBot(model) {
  return typeof model === "string" && /^grok-bot-/i.test(model);
}

async function fetchCursorGrokBotUsage({
  accessToken, sinceMs, untilMs, fetchImpl = fetch,
}) {
  const signal = AbortSignal.timeout(60000);
  async function request(method, body = {}) {
    const response = await fetchImpl(`${CURSOR_RPC_ORIGIN}/aiserver.v1.DashboardService/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
      },
      body: JSON.stringify(body),
      signal,
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Cursor ${method} returned ${response.status}`);
    const result = await response.json();
    if (!result || typeof result !== "object" || Array.isArray(result) ||
        "error" in result || "message" in result || "code" in result) {
      throw new Error(`Invalid Cursor ${method} response`);
    }
    return result;
  }
  const [{ teams = [] }, { userId }] = await Promise.all([request("GetTeams"), request("GetMe")]);
  if (!Number.isSafeInteger(userId) || userId <= 0 || !Array.isArray(teams) ||
      teams.some(team => !Number.isSafeInteger(team?.id) || team.id <= 0)) {
    throw new Error("Invalid Cursor account membership");
  }
  const records = [];
  const seenEventIds = new Set();
  const pageSize = 1000;
  for (const teamId of [null, ...new Set(teams.map(team => team.id))]) {
    const scope = teamId === null ? {} : { teamId, userId };
    const pageRequest = page => request("GetFilteredUsageEvents", {
      ...scope, page, pageSize, startDate: String(sinceMs), endDate: String(untilMs),
    });
    const first = await pageRequest(1);
    const total = first.totalUsageEventsCount ?? (Object.keys(first).length === 0 ? 0 : null);
    if (!Number.isSafeInteger(total) || total < 0) throw new Error("Invalid Cursor usage event count");
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    function collect(page, number) {
      const events = page.usageEventsDisplay ?? (total === 0 ? [] : null);
      if (!Array.isArray(events) || (number > 1 && page.totalUsageEventsCount !== total) ||
          events.length !== Math.min(pageSize, total - (number - 1) * pageSize)) {
        throw new Error("Incomplete Cursor usage event pages");
      }
      for (const event of events) {
        if (!isCursorGrokBot(event?.model)) continue;
        const timestamp = Number(event.timestamp);
        if (!Number.isSafeInteger(timestamp)) throw new Error("Invalid Cursor usage timestamp");
        if (timestamp < sinceMs || timestamp > untilMs) continue;
        const usage = event.tokenUsage ?? {};
        const counts = [usage.inputTokens ?? 0, usage.cacheReadTokens ?? 0,
          usage.cacheWriteTokens ?? 0, usage.outputTokens ?? 0];
        const cents = usage.totalCents;
        if (counts.some(n => !Number.isSafeInteger(n) || n < 0) ||
            (cents !== undefined && (!Number.isFinite(cents) || cents < 0))) {
          throw new Error("Invalid Cursor Grok Bot usage totals");
        }
        // The personal and team feeds can return the same billable event.
        // Equal timestamps and token counts alone do not identify a request.
        const eventId = typeof event.usageEventId === "string" ? event.usageEventId.trim() : "";
        if (eventId) {
          if (seenEventIds.has(eventId)) continue;
          seenEventIds.add(eventId);
        }
        const [inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens] = counts;
        records.push({
          date: new Date(timestamp).toISOString(),
          model: event.model,
          inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens,
          tokenUsage: { totalCents: cents },
        });
      }
    }
    collect(first, 1);
    for (let start = 2; start <= pageCount; start += 6) {
      const count = Math.min(6, pageCount - start + 1);
      const pages = await Promise.all(Array.from({ length: count }, (_, i) => pageRequest(start + i)));
      pages.forEach((page, i) => collect(page, start + i));
    }
  }
  return records;
}

// ── Grok Bot billing items ──
//
// Since Cursor moved Grok Bot onto the X subscription (mid-October 2026) the
// usage export and GetFilteredUsageEvents report Grok Bot runs as
// USAGE_EVENT_KIND_CUSTOM_SUBSCRIPTION events with no token usage, and since
// 2026-12-01 they report no Grok Bot events at all. The billing ledger the
// Cursor dashboard reads still carries per-request token meters, so Grok Bot
// tokens are read from there. Only the event time, model and token meters are
// kept: each item also names the account holder, which is never read.
const CURSOR_BILLING_ITEMS_URL = "https://cursor.com/api/dashboard/v2/query-billing-items";
// Cursor rejects ranges longer than 31 days.
const CURSOR_BILLING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// The largest page Cursor accepts.
const CURSOR_BILLING_PAGE_SIZE = 500;
const CURSOR_BILLING_MAX_PAGES_PER_WINDOW = 1000;
const CURSOR_BILLING_RETRY_DELAYS_MS = [1000, 3000, 9000];
const CURSOR_BILLING_USAGE_FIELDS = new Map([
  ["prompt-text-tokens", "inputTokens"],
  ["cached-prompt-text-tokens", "cacheReadTokens"],
  ["cache-write-text-tokens", "cacheWriteTokens"],
  ["completion-text-tokens", "outputTokens"],
]);

function isRetryableCursorStatus(status) {
  return status === 429 || status >= 500;
}

// Meter names arrive as `prompt-text-tokens` and, on some items, as
// `Prompt text tokens`; both mean the same meter.
function normalizeCursorBillingMeter(name) {
  return String(name).trim().toLowerCase().replace(/[\s_]+/g, "-");
}

function cursorBillingCount(value) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid Cursor billing item usage");
  return n;
}

const CURSOR_CODING_BILLING_PRODUCTS = new Set(["cursor", "grok-build"]);

function billingModelForItem(item) {
  const reported = typeof item.displayExtras?.model === "string" ? item.displayExtras.model.trim() : "";
  if (item.product === "grok-bot") {
    return isCursorGrokBot(reported) ? reported.toLowerCase() : "grok-bot-unknown";
  }
  if (reported) return reported;
  return item.product === "grok-build" ? "grok-build" : "cursor-unknown";
}

/**
 * Convert one billing item into the record shape parseCursorApiIncremental
 * takes, or null when it is not one of the requested products or carries no
 * token figures. Account-holder fields on the item are never copied.
 */
function normalizeCursorBillingItemForProducts(item, products) {
  if (!item || typeof item !== "object" || !products.has(item.product)) return null;
  const timestamp = Date.parse(item.eventTime);
  if (!Number.isFinite(timestamp)) throw new Error("Invalid Cursor billing item time");
  const model = billingModelForItem(item);
  const counts = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  const usage = item.usage && typeof item.usage === "object" ? item.usage : {};
  let meters = 0;
  for (const [name, value] of Object.entries(usage)) {
    const field = CURSOR_BILLING_USAGE_FIELDS.get(normalizeCursorBillingMeter(name));
    if (!field) continue;
    counts[field] += cursorBillingCount(value);
    meters += 1;
  }
  const hasTotal = item.totalTokens !== undefined && item.totalTokens !== null;
  // An item with neither a known meter nor a total says nothing about tokens.
  // It must not stand in as a zero-token request: billing items replace the
  // buckets of the range they were read for.
  if (meters === 0 && !hasTotal) return null;
  // The ledger replaces prior usage. Never turn an unknown meter into
  // uncached input, or replace totals using a partial or inconsistent page.
  if (hasTotal) {
    const total = cursorBillingCount(item.totalTokens);
    const known = counts.inputTokens + counts.cacheReadTokens + counts.cacheWriteTokens + counts.outputTokens;
    if (known !== total) throw new Error("Cursor billing item token meters do not match total");
  }
  const contracted = item.pricing?.contracted;
  const currency = item.pricing?.currency;
  const usd = (!currency || currency === "USD") &&
    (typeof contracted === "number" || (typeof contracted === "string" && contracted.trim()))
    ? Number(contracted) : NaN;
  return {
    date: new Date(timestamp).toISOString(),
    model,
    ...counts,
    tokenUsage: { totalCents: Number.isFinite(usd) && usd >= 0 ? usd * 100 : undefined },
  };
}

function normalizeCursorBillingItem(item) {
  return normalizeCursorBillingItemForProducts(item, new Set(["grok-bot"]));
}

function normalizeCursorCodingBillingItem(item) {
  return normalizeCursorBillingItemForProducts(item, CURSOR_CODING_BILLING_PRODUCTS);
}

/**
 * Fetch one billing product for [sinceMs, untilMs).
 *
 * The range is read in windows Cursor accepts (≤31 days), page by page. 429
 * and 5xx answers are retried a bounded number of times; any other failure,
 * or an answer that does not look like a billing page, rejects the whole
 * fetch so a partial range is never taken for a complete one.
 */
async function fetchCursorBillingProduct({
  cookie, sinceMs, untilMs, product, normalizeItem, ownsProduct,
  fetchImpl = fetch, timeoutMs = 30000,
  retryDelaysMs = CURSOR_BILLING_RETRY_DELAYS_MS,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  if (!cookie) throw new Error("Cursor billing items need a Cursor web session");
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || sinceMs >= untilMs) return [];

  // Counts pages already accepted in this fetch, across windows.
  let pagesRead = 0;
  async function requestPage(startMs, endMs, pageCursor) {
    const url = new URL(CURSOR_BILLING_ITEMS_URL);
    url.searchParams.set("scope", "user");
    // Server-side filter; items are still checked one by one below.
    url.searchParams.set("product", product);
    url.searchParams.set("startTime", new Date(startMs).toISOString());
    url.searchParams.set("endTime", new Date(endMs).toISOString());
    url.searchParams.set("pageSize", String(CURSOR_BILLING_PAGE_SIZE));
    if (pageCursor) url.searchParams.set("cursor", pageCursor);
    for (let attempt = 0; ; attempt += 1) {
      let response;
      try {
        response = await fetchImpl(url.toString(), {
          method: "GET",
          headers: {
            Accept: "application/json",
            Cookie: cookie,
            Origin: "https://cursor.com",
            Referer: "https://cursor.com/dashboard",
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          },
          // The session cookie must never follow a redirect to another host.
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        // A dropped connection or a timeout is retried like a 5xx answer.
        if (attempt < retryDelaysMs.length) {
          await sleep(retryDelaysMs[attempt]);
          continue;
        }
        remapCursorFetchTimeout(err);
      }
      if (response.status === 401 || response.status === 403) {
        const error = new Error("Cursor session expired — re-login in Cursor to refresh");
        error.code = "AUTH_EXPIRED";
        throw error;
      }
      if (isRetryableCursorStatus(response.status) && attempt < retryDelaysMs.length) {
        await sleep(retryDelaysMs[attempt]);
        continue;
      }
      if (!response.ok) throw new Error(`Cursor billing items returned ${response.status}`);
      let text;
      try {
        text = await response.text();
      } catch (err) {
        // The body broke off mid-read: as transient as a dropped connection.
        if (attempt < retryDelaysMs.length) {
          await sleep(retryDelaysMs[attempt]);
          continue;
        }
        remapCursorFetchTimeout(err);
      }
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error("Invalid Cursor billing items response");
      }
      const pagination = body?.pagination;
      // An individual account without a team gets HTTP 200 and
      // `{"availability":"missing_team_id"}` instead of a page (#1279). That is
      // "billing items are not offered to this account", not a broken answer:
      // report it as unavailable so sync can leave Grok Bot to the older
      // sources without calling the response invalid. Only that observed
      // answer, and only as the very first response of the fetch, qualifies:
      // any other availability value, or one that interrupts a range whose
      // earlier pages were read, stays an invalid response.
      if (body && typeof body === "object" && !Array.isArray(body) &&
          body.availability === "missing_team_id" && pagesRead === 0 &&
          body.data === undefined && pagination === undefined) {
        const error = new Error(`Cursor billing items are not available for this account (${body.availability})`);
        error.code = "CURSOR_BILLING_UNAVAILABLE";
        throw error;
      }
      if (!body || !Array.isArray(body.data) || !pagination || typeof pagination.hasMore !== "boolean" ||
          (pagination.hasMore && (typeof pagination.nextCursor !== "string" || !pagination.nextCursor))) {
        throw new Error("Invalid Cursor billing items response");
      }
      pagesRead += 1;
      return body;
    }
  }

  const records = [];
  const seen = new Set();
  for (let windowStart = sinceMs; windowStart < untilMs; windowStart += CURSOR_BILLING_WINDOW_MS) {
    const windowEnd = Math.min(untilMs, windowStart + CURSOR_BILLING_WINDOW_MS);
    let pageCursor = null;
    const cursorsSeen = new Set();
    for (let page = 0; ; page += 1) {
      if (page >= CURSOR_BILLING_MAX_PAGES_PER_WINDOW) throw new Error("Too many Cursor billing item pages");
      const body = await requestPage(windowStart, windowEnd, pageCursor);
      for (const item of body.data) {
        const record = normalizeItem(item);
        if (!record) {
          if (!item?.product || (ownsProduct(item.product) && item.hasTokenMeters !== false)) {
            throw new Error("Incomplete Cursor billing item");
          }
          continue;
        }
        const timestamp = Date.parse(record.date);
        if (timestamp < windowStart || timestamp >= windowEnd) continue;
        // An item can be listed twice when the ledger shifts between pages.
        const id = typeof item.billingItemId === "string" ? item.billingItemId : null;
        if (id) {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        records.push(record);
      }
      if (!body.pagination.hasMore) break;
      pageCursor = body.pagination.nextCursor;
      if (cursorsSeen.has(pageCursor)) throw new Error("Cursor billing items pagination did not advance");
      cursorsSeen.add(pageCursor);
    }
  }
  return records;
}

/**
 * Fetch Grok Bot usage from Cursor's billing items for [sinceMs, untilMs).
 */
async function fetchCursorGrokBotBillingItems(options) {
  return fetchCursorBillingProduct({
    ...options,
    product: "grok-bot",
    normalizeItem: normalizeCursorBillingItem,
    ownsProduct: product => product === "grok-bot",
  });
}

/**
 * Fetch the merged coding product from Cursor's billing items.
 *
 * Grok Build local usage is the primary ledger. Cursor billing supplements
 * history and sessions the local Grok files no longer hold. The ledger used
 * both `cursor` and `grok-build`. Grok Bot stays on its own product filter,
 * and chat usage is not part of the Cursor coding ledger.
 */
async function fetchCursorCodingBillingItems(options) {
  const records = [];
  for (const product of CURSOR_CODING_BILLING_PRODUCTS) {
    records.push(...await fetchCursorBillingProduct({
      ...options,
      product,
      normalizeItem: normalizeCursorCodingBillingItem,
      ownsProduct: value => CURSOR_CODING_BILLING_PRODUCTS.has(value),
    }));
  }
  return records;
}

function readProtoVarint(buffer, offset) {
  let value = 0n;
  let shift = 0n;
  for (let i = offset; i < buffer.length && i < offset + 10; i += 1) {
    const byte = buffer[i];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, offset: i + 1 };
    shift += 7n;
  }
  throw new Error("Cursor API returned malformed protobuf");
}

function readProtoFields(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const fields = [];
  let offset = 0;
  while (offset < buffer.length) {
    const tag = readProtoVarint(buffer, offset);
    offset = tag.offset;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x07n);
    if (!Number.isInteger(fieldNumber) || fieldNumber <= 0) {
      throw new Error("Cursor API returned malformed protobuf");
    }
    if (wireType === 0) {
      const decoded = readProtoVarint(buffer, offset);
      fields.push({ fieldNumber, wireType, value: decoded.value });
      offset = decoded.offset;
    } else if (wireType === 1) {
      if (offset + 8 > buffer.length) throw new Error("Cursor API returned malformed protobuf");
      fields.push({ fieldNumber, wireType, value: buffer.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 2) {
      const decodedLength = readProtoVarint(buffer, offset);
      offset = decodedLength.offset;
      const length = Number(decodedLength.value);
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > buffer.length) {
        throw new Error("Cursor API returned malformed protobuf");
      }
      fields.push({ fieldNumber, wireType, value: buffer.subarray(offset, offset + length) });
      offset += length;
    } else if (wireType === 5) {
      if (offset + 4 > buffer.length) throw new Error("Cursor API returned malformed protobuf");
      fields.push({ fieldNumber, wireType, value: buffer.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error("Cursor API returned unsupported protobuf wire type");
    }
  }
  return fields;
}

function protoTimestampToIso(input) {
  let seconds = null;
  let nanos = 0n;
  for (const field of readProtoFields(input)) {
    if (field.fieldNumber === 1 && field.wireType === 0) seconds = field.value;
    if (field.fieldNumber === 2 && field.wireType === 0) nanos = field.value;
  }
  if (seconds === null || nanos < 0n || nanos > 999_999_999n) return null;
  const milliseconds = Number(seconds) * 1000 + Number(nanos) / 1_000_000;
  if (!Number.isFinite(milliseconds)) return null;
  try {
    return new Date(milliseconds).toISOString();
  } catch {
    return null;
  }
}

function decodeCursorSandAccessStatus(input) {
  let state = 0;
  let blockReason = 0;
  for (const field of readProtoFields(input)) {
    if (field.fieldNumber === 1 && field.wireType === 0) state = Number(field.value);
    if (field.fieldNumber === 3 && field.wireType === 0) blockReason = Number(field.value);
  }
  return { state, blockReason, granted: state === 1 };
}

function decodeCursorSandUsageStatus(input) {
  const result = {
    currentPeriodStart: null,
    nextResetAt: null,
    usagePercent: null,
    includedLimitZero: false,
    availableBankedResetCount: 0,
    usesPooledEnterpriseAllowance: false,
    hasAvailableUsage: false,
    hasNonZeroIncludedLimit: false,
  };
  for (const field of readProtoFields(input)) {
    if (field.fieldNumber === 1 && field.wireType === 2) {
      result.currentPeriodStart = protoTimestampToIso(field.value);
    } else if (field.fieldNumber === 2 && field.wireType === 2) {
      result.nextResetAt = protoTimestampToIso(field.value);
    } else if (field.fieldNumber === 3 && field.wireType === 1) {
      result.usagePercent = field.value.readDoubleLE(0);
    } else if (field.fieldNumber === 4 && field.wireType === 0) {
      result.includedLimitZero = field.value !== 0n;
    } else if (field.fieldNumber === 5 && field.wireType === 0) {
      result.availableBankedResetCount = Number(field.value);
    } else if (field.fieldNumber === 6 && field.wireType === 0) {
      result.usesPooledEnterpriseAllowance = field.value !== 0n;
    } else if (field.fieldNumber === 7 && field.wireType === 0) {
      result.hasAvailableUsage = field.value !== 0n;
    } else if (field.fieldNumber === 8 && field.wireType === 0) {
      result.hasNonZeroIncludedLimit = field.value !== 0n;
    }
  }
  if (!Number.isFinite(result.usagePercent)) result.usagePercent = null;
  return result;
}

async function fetchCursorProtoRpc({ url, accessToken, timeoutMs = 15000, fetchImpl = fetch }) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/proto",
      "Connect-Protocol-Version": "1",
    },
    body: Buffer.alloc(0),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 401 || res.status === 403) {
    const err = new Error("Cursor session expired — re-login in Cursor to refresh");
    err.code = "AUTH_EXPIRED";
    throw err;
  }
  if (res.status !== 200) throw new Error(`Cursor API returned ${res.status}`);
  const contentType = String(res.headers?.get?.("content-type") || "").toLowerCase();
  if (!contentType.startsWith("application/proto")) {
    throw new Error("Cursor API returned an unexpected response type");
  }
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > CURSOR_RPC_MAX_RESPONSE_BYTES) {
    throw new Error("Cursor API returned an oversized response");
  }
  return body;
}

async function fetchCursorSandAccessStatus({ accessToken, timeoutMs, fetchImpl = fetch }) {
  const body = await fetchCursorProtoRpc({
    url: CURSOR_SAND_ACCESS_URL,
    accessToken,
    timeoutMs,
    fetchImpl,
  });
  return decodeCursorSandAccessStatus(body);
}

async function fetchCursorSandUsageStatus({ accessToken, timeoutMs, fetchImpl = fetch }) {
  const body = await fetchCursorProtoRpc({
    url: CURSOR_SAND_USAGE_URL,
    accessToken,
    timeoutMs,
    fetchImpl,
  });
  return decodeCursorSandUsageStatus(body);
}

function fetchUrlRaw({ urlStr, cookie, timeoutMs = 30000, fetchImpl = fetch }) {
  const transfer = csvTransfer(timeoutMs);
  return fetchImpl(urlStr, {
    method: "GET",
    headers: {
      Accept: "*/*",
      Cookie: cookie,
      Referer: "https://www.cursor.com/settings",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    },
    // Keep manual: the previous hop did not follow a second redirect.
    // redirect:"follow" would turn a second 301/302/308 into a silent
    // success and may drop the explicit Cookie on a cross-host hop.
    redirect: "manual",
    signal: transfer.signal,
  }).then(async (res) => {
    if (res.status === 401 || res.status === 403) {
      const err = new Error("Cursor session expired — re-login in Cursor to refresh");
      err.code = "AUTH_EXPIRED";
      throw err;
    }
    if (res.status !== 200) {
      throw new Error(`Cursor API returned ${res.status} after redirect`);
    }
    return transfer.read(res);
  }).catch(remapCursorFetchTimeout).finally(transfer.close);
}

// ── CSV parsing ──

/**
 * Parse Cursor usage CSV into structured records.
 *
 * Column order has changed multiple times (e.g. new "Cloud Agent ID",
 * "Automation ID" columns inserted before "Kind"). Resolve columns by
 * header name instead of fixed index so the parser keeps working across
 * future Cursor updates.
 *
 * Known required columns: Date, Model, Input (w/ Cache Write),
 * Input (w/o Cache Write), Cache Read, Output Tokens, Total Tokens.
 * Optional: Kind, Max Mode, Cost, attribution IDs.
 *
 * An export with rows but without a required column names the missing
 * columns: reading it as empty would leave Cursor looking like
 * it tracks nothing, with nothing to say why (#1128). So does an answer that
 * is not a CSV at all — a sign-in or an error page in HTML or JSON, in one
 * line or more — without echoing the page. An export with no rows at all is
 * empty, as before.
 */
// A CSV's first line names its columns. An answer that opens with markup or a
// JSON bracket is a page — Cursor's sign-in, or an error — sent in place of the
// export, however long it is. Said without the page itself, which can be long
// and is no use to anyone reading the log.
function assertCursorCsvBody(firstLine) {
  if (/^\s*[<[{]/.test(firstLine)) {
    throw new Error("Cursor usage export is not a CSV: the answer looks like a sign-in or error page");
  }
}

function parseCursorCsv(csvText) {
  const normalizedText = String(csvText || "").replace(/^\uFEFF/, "");
  const lines = normalizedText.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length > 0) assertCursorCsvBody(lines[0]);
  if (lines.length < 2) return [];

  const headerFields = parseCsvLine(lines[0]).map((f) => stripQuotes(f));
  const columnIndex = new Map();
  for (let i = 0; i < headerFields.length; i++) {
    columnIndex.set(headerFields[i], i);
  }

  const dateIdx = columnIndex.get("Date");
  const modelIdx = columnIndex.get("Model");
  const inputWithIdx = columnIndex.get("Input (w/ Cache Write)");
  const inputWithoutIdx = columnIndex.get("Input (w/o Cache Write)");
  const cacheReadIdx = columnIndex.get("Cache Read");
  const outputIdx = columnIndex.get("Output Tokens");
  const totalIdx = columnIndex.get("Total Tokens");
  const costIdx = columnIndex.get("Cost");
  const kindIdx = columnIndex.get("Kind");
  const maxModeIdx = columnIndex.get("Max Mode");
  const turnIdx = columnIndex.get("Turn ID");
  const sessionIdx = columnIndex.get("Session ID");
  const cloudIdx = columnIndex.get("Cloud Agent ID");
  const automationIdx = columnIndex.get("Automation ID");
  const sourceIdx = columnIndex.get("Source");

  // Cursor has added columns before (Cloud Agent ID, Automation ID). A column
  // renamed or dropped would otherwise make every export read as empty, and
  // Cursor would look like it tracks nothing, with nothing to say why (#1128).
  const missing = Object.entries({
    "Date": dateIdx, "Model": modelIdx, "Input (w/ Cache Write)": inputWithIdx,
    "Input (w/o Cache Write)": inputWithoutIdx, "Cache Read": cacheReadIdx,
    "Output Tokens": outputIdx, "Total Tokens": totalIdx,
  }).filter(([, idx]) => idx === undefined).map(([column]) => column);
  if (missing.length > 0) {
    throw new Error(
      `Cursor usage export has no ${missing.join(", ")} column${missing.length > 1 ? "s" : ""}`,
    );
  }

  const minFields = Math.max(
    dateIdx, modelIdx, inputWithIdx, inputWithoutIdx, cacheReadIdx, outputIdx, totalIdx,
  ) + 1;

  const records = [];
  for (let i = 1; i < lines.length; i++) {
    const fields = parseCsvLine(lines[i]);
    if (!fields || fields.length < minFields) continue;

    const inputWithCache = toNum(fields[inputWithIdx]);
    const inputWithoutCache = toNum(fields[inputWithoutIdx]);
    const record = {
      date: stripQuotes(fields[dateIdx]),
      kind: kindIdx !== undefined ? stripQuotes(fields[kindIdx]) : "unknown",
      model: stripQuotes(fields[modelIdx]),
      maxMode: maxModeIdx !== undefined ? stripQuotes(fields[maxModeIdx]) : "No",
      sourceScope: CURSOR_SOURCE_SCOPE,
      billableKind: isCursorBillableKind(kindIdx !== undefined ? fields[kindIdx] : "unknown")
        ? "billable"
        : "non_billable",
      inputTokens: inputWithoutCache,
      cacheWriteTokens: Math.max(0, inputWithCache - inputWithoutCache),
      cacheReadTokens: toNum(fields[cacheReadIdx]),
      outputTokens: toNum(fields[outputIdx]),
      totalTokens: toNum(fields[totalIdx]),
      cost: costIdx !== undefined && /^\$?\d+(?:\.\d+)?$/.test(stripQuotes(fields[costIdx]).trim())
        ? Number(stripQuotes(fields[costIdx]).trim().replace(/^\$/, "")) : null,
    };
    // Optional evidence only. Ordinary exports do not identify the client.
    if (turnIdx !== undefined) record.turnId = stripQuotes(fields[turnIdx]);
    if (sessionIdx !== undefined) record.sessionId = stripQuotes(fields[sessionIdx]);
    if (sourceIdx !== undefined) record.client = stripQuotes(fields[sourceIdx]);
    if (stripQuotes(fields[cloudIdx]) || stripQuotes(fields[automationIdx])) record.remote = true;

    // Token presence is judged on the component columns (not the Total
    // column) so a cache-read-only row survives even when Cursor's Total
    // disagrees — the isAllZeroUsage gate downstream counts these same
    // component fields. Request-only rows (e.g. bot/automation calls that
    // consumed no tokens, issue #998) are real usage events: they are kept
    // when the row carries a model identity, so parseCursorApiIncremental
    // can import them as 0-token/1-request records pairing with the #997
    // cloud-side request retention. Rows with no tokens and no model are
    // degenerate placeholders and stay dropped.
    const hasTokens =
      record.inputTokens > 0 ||
      record.cacheWriteTokens > 0 ||
      record.cacheReadTokens > 0 ||
      record.outputTokens > 0;
    if (!hasTokens && !String(record.model || "").trim()) continue;

    records.push(record);
  }

  return records;
}

/**
 * Normalize a Cursor CSV record to TokenTracker's standard token format.
 */
function normalizeCursorUsage(record) {
  const { amount, eventCostCoverage } = require("./cost-provenance");
  const inputTokens = Math.max(0, Math.floor(record.inputTokens || 0));
  const cacheWrite = Math.max(0, Math.floor(record.cacheWriteTokens || 0));
  const cacheRead = Math.max(0, Math.floor(record.cacheReadTokens || 0));
  const outputTokens = Math.max(0, Math.floor(record.outputTokens || 0));
  const totalTokens = inputTokens + outputTokens + cacheWrite + cacheRead;
  const result = {
    input_tokens: inputTokens,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: outputTokens,
    reasoning_output_tokens: 0,
    total_tokens: totalTokens,
    // Usage tracking and billing are orthogonal: a Cursor Enterprise /
    // Included-in-Pro request still consumes tokens even when the user
    // pays nothing for them. Cost is computed independently from
    // per-column tokens × MODEL_PRICING (see computeRowCost — it never
    // reads this field), while the dashboard headline reads
    // billable_total_tokens. Writing 0 here silently hides non-billable
    // Cursor usage from the headline once any other source pushes the
    // aggregate billable above 0 (see GitHub issue #106).
    // isCursorBillableKind is retained for a future paid-vs-included
    // breakdown via a separate is_billable field, not by overloading the
    // token count.
    billable_total_tokens: totalTokens,
  };
  // The CSV Cost column is paid/export cost, NOT API-equivalent list price.
  // Only opaque Bot products use this path; preserve subscription metadata.
  if (/^grok-bot-/.test(String(record.model || "").toLowerCase())) {
    const cents = amount(record.tokenUsage?.totalCents);
    const usd = cents === null ? amount(record.cost) : cents / 100;
    result.cost_coverage = eventCostCoverage(result, usd, cents === null ? "cursor_csv_cost" : "cursor_total_cents");
    result.total_cost_usd = usd ?? 0;
  }
  return result;
}

function isCursorBillableKind(kind) {
  const normalized = String(kind || "").trim().toLowerCase();
  if (!normalized) return true;
  if (normalized.includes("no charge")) return false;
  if (normalized === "free") return false;
  return true;
}

// ── CSV helpers ──

function parseCsvLine(line) {
  const fields = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === "," && !inQuotes) {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function stripQuotes(s) {
  if (!s) return "";
  const trimmed = s.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function toNum(s) {
  const n = Number(stripQuotes(s));
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function toFloat(s) {
  const cleaned = stripQuotes(s).replace(/[$,]/g, "");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

module.exports = {
  resolveCursorPaths,
  isCursorInstalled,
  readCursorAccessTokenFromStateDb,
  extractCursorAuth,
  extractCursorSessionToken,
  readGrokCursorSessionAuth,
  fetchCursorUsageCsv,
  fetchCursorGrokBotUsage,
  fetchCursorGrokBotBillingItems,
  fetchCursorCodingBillingItems,
  normalizeCursorBillingItem,
  normalizeCursorCodingBillingItem,
  isCursorGrokBot,
  fetchCursorUsageSummary,
  decodeCursorSandAccessStatus,
  decodeCursorSandUsageStatus,
  fetchCursorSandAccessStatus,
  fetchCursorSandUsageStatus,
  parseCursorCsv,
  isCursorBillableKind,
  normalizeCursorUsage,
};
