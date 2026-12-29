"use strict";

// Read-only MCP server (Streamable HTTP, JSON-RPC 2.0) exposing TokenTracker's
// local usage summary and provider quota limits to AI agents. No billing,
// cancellation or settings tools are exposed, and no request mutates state.

const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const pkg = require("../../package.json");
const {
  readQueueData,
  getTimeZoneContext,
  buildUsageSummaryPayload,
  getRequestedUsageScope,
} = require("./local-api");
const { computeRowCost } = require("./pricing");
const { getUsageLimits, USAGE_LIMITS_PROVIDER_IDS } = require("./usage-limits");
const { filterRowsByUsageScope } = require("./source-metadata");
const { filterRowsByProfile } = require("./profile-source");
const { readManualLimits, MANUAL_POOL_PROVIDERS } = require("./manual-limits");
const {
  buildLimitsPayload,
  MANUAL_PROVIDERS,
  PROVIDER_WINDOWS,
} = require("./quota-windows");

const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const MAX_BODY_BYTES = 1024 * 1024;
const SERVER_NAME = "tokentracker";
const SERVER_INSTRUCTIONS = [
  "TokenTracker read-only MCP server.",
  "get_usage_limits returns remaining subscription quotas (OpenKodo, Command Code, Codex, Claude, etc.).",
  "get_usage_summary returns token totals and USD cost for a period or explicit local dates.",
  "All tools are read-only; nothing here can change, buy, cancel or configure a subscription.",
].join(" ");

class ToolInputError extends Error {}

function inputError(message) {
  throw new ToolInputError(message);
}

// ---------------------------------------------------------------------------
// Date ranges (mirrors dashboard/src/lib/date-range.ts getRangeForPeriod)
// ---------------------------------------------------------------------------

function isValidDateString(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

const dayFormatterCache = new Map();

function getDayFormatter(timeZone) {
  const key = timeZone || "";
  if (dayFormatterCache.has(key)) return dayFormatterCache.get(key);
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || undefined,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormatterCache.set(key, formatter);
    return formatter;
  } catch {
    dayFormatterCache.set(key, null);
    return null;
  }
}

function dayKeyWithFormatter(dt, formatter) {
  try {
    const parts = formatter.formatToParts(dt);
    const values = {};
    for (const part of parts) {
      if (part.type === "year" || part.type === "month" || part.type === "day") values[part.type] = part.value;
    }
    return values.year && values.month && values.day ? `${values.year}-${values.month}-${values.day}` : "";
  } catch {
    return dt.toISOString().slice(0, 10);
  }
}

function localDayKey(date, timeZone) {
  const dt = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(dt.getTime())) return "";
  const formatter = getDayFormatter(timeZone);
  if (!formatter) return dt.toISOString().slice(0, 10);
  return dayKeyWithFormatter(dt, formatter);
}

function shiftUtcDay(dayString, delta) {
  const dt = new Date(`${dayString}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

/**
 * Local calendar range for a period: day = today, week = Monday..Sunday,
 * month = 1st..last day, total = last 24 months (month-aligned start).
 */
function getRangeForPeriod(period, { timeZone, now = new Date() } = {}) {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const to = localDayKey(now, tz);
  if (!to) inputError("Could not resolve today's date in the requested timezone.");
  const [year, month, dayOfMonth] = to.split("-").map(Number);
  if (period === "day") return { from: to, to };
  if (period === "week") {
    const todayUtc = new Date(`${to}T00:00:00Z`);
    const mondayOffset = (todayUtc.getUTCDay() + 6) % 7;
    const from = shiftUtcDay(to, -mondayOffset);
    return { from, to: shiftUtcDay(from, 6) };
  }
  if (period === "month") {
    const first = new Date(Date.UTC(year, month - 1, 1));
    const last = new Date(Date.UTC(year, month, 0));
    return { from: first.toISOString().slice(0, 10), to: last.toISOString().slice(0, 10) };
  }
  if (period === "total") {
    const start = new Date(Date.UTC(year, month - 1 - 23, 1));
    return { from: start.toISOString().slice(0, 10), to };
  }
  inputError(`Unknown period "${period}". Use day, week, month or total (or supply from and to).`);
}

function resolveTimeZone(value) {
  if (value === undefined || value === null || value === "") {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }
  if (typeof value !== "string") inputError("timezone must be an IANA time zone name such as Asia/Tokyo.");
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value }).format(new Date());
  } catch {
    inputError(`Unknown timezone "${value}". Use an IANA name such as Asia/Tokyo.`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const KNOWN_PROVIDER_IDS = new Set([
  ...USAGE_LIMITS_PROVIDER_IDS,
  ...MANUAL_PROVIDERS,
]);

const TOOL_DEFINITIONS = [
  {
    name: "get_usage_limits",
    title: "Get AI pool quota limits",
    description:
      "Return remaining quota windows for each AI subscription pool on this machine (Codex, Claude, Cursor, "
      + "OpenCode Go, Command Code, OpenKodo, Muse, ChatGPT, Dots and others). Read-only. Each provider carries "
      + "status (ok | stale | error | no_windows | manual), plan label, updated_at and pool windows with "
      + "used_percent, remaining_percent, used/limit/remaining amounts, unit and reset_at. Providers without any "
      + "reading are omitted; providers that failed keep their error message so a failure is never shown as 0 remaining. "
      + "Muse / ChatGPT / Dots readings come from manual entries recorded with `tokentracker mcp manual set` when no live quota exists.",
    inputSchema: {
      type: "object",
      properties: {
        providers: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of provider ids to include (e.g. [\"openkodo\", \"commandCode\"]).",
        },
        refresh: {
          type: "boolean",
          description: "Bypass TokenTracker's limits cache and poll providers again (default false).",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "get_usage_summary",
    title: "Get token usage and cost summary",
    description:
      "Return token totals and USD cost from this machine's TokenTracker queue for a period (day, week, "
      + "month or total = last 24 months) or explicit local from/to dates (YYYY-MM-DD). Includes rolling 7-day and "
      + "30-day totals and a per-source breakdown. Read-only local data.",
    inputSchema: {
      type: "object",
      properties: {
        period: {
          type: "string",
          enum: ["day", "week", "month", "total"],
          description: "Calendar range in the timezone below. Default week (Monday..Sunday). Ignored when from/to are given.",
        },
        from: { type: "string", description: "Local start date YYYY-MM-DD (provide together with to)." },
        to: { type: "string", description: "Local end date YYYY-MM-DD (provide together with from)." },
        timezone: { type: "string", description: "IANA timezone, e.g. Asia/Tokyo. Defaults to the machine timezone." },
        scope: {
          type: "string",
          enum: ["all", "personal"],
          description: "all (default) or personal (exclude account-level sources such as Cursor).",
        },
        profile: { type: "string", description: "Optional exact source profile name, e.g. claude@work." },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

function normalizeProviderSelection(value) {
  if (value === undefined || value === null) return null;
  let list;
  if (Array.isArray(value)) list = value;
  else if (typeof value === "string") list = value.split(",");
  else inputError("providers must be an array of provider ids.");
  const ids = list.map((item) => String(item || "").trim()).filter(Boolean);
  if (ids.length === 0) return null;
  const unknown = ids.filter((id) => !KNOWN_PROVIDER_IDS.has(id));
  if (unknown.length > 0) {
    inputError(`Unknown provider id(s): ${unknown.join(", ")}. Known providers: ${[...KNOWN_PROVIDER_IDS].join(", ")}.`);
  }
  return new Set(ids);
}

async function buildSourcesBreakdown(rows, { from, to, timeZone }) {
  const bySource = new Map();
  const formatter = getDayFormatter(timeZone);
  for (let index = 0; index < rows.length; index += 1) {
    if (index > 0 && index % 2000 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const row = rows[index];
    if (!row || !row.hour_start) continue;
    const dt = row.hour_start instanceof Date ? row.hour_start : new Date(row.hour_start);
    if (!Number.isFinite(dt.getTime())) continue;
    const day = formatter ? dayKeyWithFormatter(dt, formatter) : dt.toISOString().slice(0, 10);
    if (!day || day < from || day > to) continue;
    const source = String(row.source || "unknown");
    let entry = bySource.get(source);
    if (!entry) {
      entry = { source, total_tokens: 0, billable_total_tokens: 0, total_cost_usd: 0, conversation_count: 0 };
      bySource.set(source, entry);
    }
    entry.total_tokens += Number(row.total_tokens || 0);
    entry.billable_total_tokens += Number(row.billable_total_tokens ?? row.total_tokens ?? 0);
    entry.total_cost_usd += computeRowCost(row);
    entry.conversation_count += Number(row.conversation_count || 0);
  }
  return [...bySource.values()]
    .map((entry) => ({ ...entry, total_cost_usd: Number(entry.total_cost_usd.toFixed(6)) }))
    .sort((a, b) => b.billable_total_tokens - a.billable_total_tokens || a.source.localeCompare(b.source));
}

function createToolHandlers({
  deps,
  trackerDir,
  queuePath,
  home,
  env,
  platform,
}) {
  const now = typeof deps.now === "function" ? deps.now : () => new Date();
  const limitsImpl = deps.getUsageLimits || getUsageLimits;
  const readQueue = deps.readQueueData || readQueueData;
  const readManual = deps.readManualLimits || readManualLimits;
  const summaryBuilder = deps.buildUsageSummaryPayload || buildUsageSummaryPayload;

  async function runUsageLimits(rawArgs) {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    if (args.refresh !== undefined && typeof args.refresh !== "boolean") {
      inputError("refresh must be a boolean.");
    }
    const selected = normalizeProviderSelection(args.providers);
    const snapshot = await limitsImpl({
      home,
      trackerDir,
      env,
      platform,
      forceRefresh: args.refresh === true,
    });
    const manualEntries = readManual({ trackerDir }).providers || {};
    const payload = buildLimitsPayload(snapshot, manualEntries, { nowMs: now().getTime() });
    if (selected) {
      payload.providers = payload.providers.filter((row) => selected.has(row.provider));
    }
    return payload;
  }

  async function runUsageSummary(rawArgs) {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const timezone = resolveTimeZone(args.timezone);
    const scope = args.scope === undefined ? "all" : args.scope;
    if (scope !== "all" && scope !== "personal") {
      inputError('scope must be "all" or "personal".');
    }
    if (args.profile !== undefined && typeof args.profile !== "string") {
      inputError("profile must be a string.");
    }
    const hasFrom = args.from !== undefined && args.from !== null && args.from !== "";
    const hasTo = args.to !== undefined && args.to !== null && args.to !== "";
    let from;
    let to;
    let period;
    if (hasFrom || hasTo) {
      if (!hasFrom || !hasTo) inputError("Provide both from and to (YYYY-MM-DD).");
      if (!isValidDateString(args.from)) inputError(`Invalid from date "${args.from}". Use YYYY-MM-DD.`);
      if (!isValidDateString(args.to)) inputError(`Invalid to date "${args.to}". Use YYYY-MM-DD.`);
      if (args.from > args.to) inputError("from must not be after to.");
      from = args.from;
      to = args.to;
      period = "custom";
    } else {
      period = args.period === undefined ? "week" : args.period;
      if (!["day", "week", "month", "total"].includes(period)) {
        inputError('period must be "day", "week", "month" or "total" (or supply from and to).');
      }
      ({ from, to } = getRangeForPeriod(period, { timeZone: timezone, now: now() }));
    }

    const url = new URL("http://localhost/functions/tokentracker-usage-summary");
    url.searchParams.set("from", from);
    url.searchParams.set("to", to);
    url.searchParams.set("tz", timezone);
    if (scope === "personal") url.searchParams.set("scope", "personal");
    if (typeof args.profile === "string" && args.profile.trim()) {
      url.searchParams.set("profile", args.profile.trim());
    }

    const allRows = await readQueue(queuePath);
    const scoped = filterRowsByUsageScope(allRows, getRequestedUsageScope(url));
    const rows = filterRowsByProfile(scoped, url.searchParams.get("profile") || "");
    // buildUsageSummaryPayload only needs from/to/tz from the URL; the scope
    // helper above already filtered the rows.
    const timeZoneContext = getTimeZoneContext(url);
    const payload = await summaryBuilder(rows, url, rows);
    const sources = await buildSourcesBreakdown(rows, { from, to, timeZone: timeZoneContext.timeZone || timezone });
    return {
      period,
      from,
      to,
      timezone,
      scope,
      profile: url.searchParams.get("profile") || null,
      days: payload.days,
      totals: payload.totals,
      rolling: payload.rolling,
      sources,
    };
  }

  return { runUsageLimits, runUsageSummary, now };
}

// ---------------------------------------------------------------------------
// HTTP transport (Streamable HTTP)
// ---------------------------------------------------------------------------

function jsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function toolTextResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  };
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = payload === undefined ? "" : JSON.stringify(payload);
  const headers = {
    ...(payload === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  };
  res.writeHead(statusCode, headers);
  res.end(body);
}

function isLoopbackAddress(address) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const host = String(hostHeader).trim().toLowerCase();
  if (host.startsWith("[")) return host.startsWith("[::1]");
  const name = host.split(":")[0];
  return name === "localhost" || name === "127.0.0.1";
}

function isAllowedOrigin(originHeader, hostHeader) {
  if (!originHeader) return true; // non-browser clients (Muse, CLI, etc.) send no Origin
  let origin;
  try {
    origin = new URL(String(originHeader));
  } catch {
    return false;
  }
  if (origin.protocol !== "http:" && origin.protocol !== "https:") return false;
  const originHost = origin.host.toLowerCase();
  if (isLoopbackHostHeader(originHost)) return true;
  if (hostHeader && originHost === String(hostHeader).trim().toLowerCase()) return true;
  return false;
}

function createMcpHttpHandler({
  token = "",
  tools,
  now = () => new Date(),
}) {
  const { runUsageLimits, runUsageSummary } = tools;

  function checkAuth(req) {
    if (!token) return true;
    const header = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const prefix = "bearer ";
    if (header.length <= prefix.length || header.slice(0, prefix.length).toLowerCase() !== prefix) {
      return false;
    }
    const provided = Buffer.from(header.slice(prefix.length).trim());
    const expected = Buffer.from(token);
    if (provided.length !== expected.length) return false;
    return crypto.timingSafeEqual(provided, expected);
  }

  async function callTool(name, args) {
    try {
      if (name === "get_usage_limits") return toolTextResult(await runUsageLimits(args));
      if (name === "get_usage_summary") return toolTextResult(await runUsageSummary(args));
      return null;
    } catch (error) {
      if (error instanceof ToolInputError) {
        return { content: [{ type: "text", text: error.message }], isError: true };
      }
      const message = error?.message || String(error);
      return { content: [{ type: "text", text: `Tool failed: ${message}` }], isError: true };
    }
  }

  async function handleJsonRpcMessage(message) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return jsonRpcError(null, -32600, "Invalid Request");
    }
    const { method, id, params } = message;
    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    if (typeof method !== "string" || method.length === 0) {
      if ("result" in message || "error" in message) return null;
      return hasId ? jsonRpcError(id, -32600, "Invalid Request") : null;
    }
    // JSON-RPC notifications are identified by the absence of an id, not by
    // their method name. They never receive a result or an error response.
    if (!hasId || method.startsWith("notifications/")) return null;

    if (method === "initialize") {
      const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: pkg.version },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    if (method === "ping") {
      return jsonRpcResult(id, {});
    }
    if (method === "tools/list") {
      return jsonRpcResult(id, { tools: TOOL_DEFINITIONS });
    }
    if (method === "tools/call") {
      const toolName = params && typeof params.name === "string" ? params.name : "";
      const args = params && params.arguments !== undefined ? params.arguments : {};
      if (!toolName || (toolName !== "get_usage_limits" && toolName !== "get_usage_summary")) {
        return jsonRpcError(id, -32602, `Unknown tool: ${toolName || "(missing name)"}`);
      }
      if (args !== null && (typeof args !== "object" || Array.isArray(args))) {
        return jsonRpcError(id, -32602, "tools/call arguments must be an object");
      }
      const result = await callTool(toolName, args || {});
      return jsonRpcResult(id, result);
    }
    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  return async function handleMcpHttp(req, res, url = null) {
    const requestUrl = url || new URL(req.url || "/", "http://localhost");
    const hostHeader = req.headers.host || "";

    if (requestUrl.pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, { ok: true, name: SERVER_NAME, version: pkg.version });
      return;
    }

    if (!checkAuth(req)) {
      sendJson(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": "Bearer" });
      return;
    }
    if (requestUrl.pathname !== "/mcp" && requestUrl.pathname !== "/") {
      sendJson(res, 404, { error: "Not Found" });
      return;
    }
    if (!isAllowedOrigin(req.headers.origin, hostHeader)) {
      sendJson(res, 403, { error: "Forbidden origin" });
      return;
    }
    if (req.method === "GET") {
      // No server-initiated SSE stream; 405 is the spec-allowed response.
      sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
      return;
    }
    if (req.method === "DELETE") {
      sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
      return;
    }

    const chunks = [];
    let size = 0;
    let aborted = false;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        break;
      }
      chunks.push(chunk);
    }
    if (aborted) {
      sendJson(res, 413, { error: "Payload Too Large" });
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      sendJson(res, 400, jsonRpcError(null, -32700, "Parse error"));
      return;
    }

    const messages = Array.isArray(parsed) ? parsed : [parsed];
    if (messages.length === 0) {
      sendJson(res, 400, jsonRpcError(null, -32600, "Invalid Request"));
      return;
    }
    const responses = [];
    for (const message of messages) {
      const response = await handleJsonRpcMessage(message);
      if (response) responses.push(response);
    }
    if (responses.length === 0) {
      res.writeHead(202, { "Content-Length": 0, "Cache-Control": "no-store" });
      res.end();
      return;
    }
    sendJson(res, 200, Array.isArray(parsed) ? responses : responses[0]);
  };
}

/**
 * Start the MCP HTTP server. Exposed for tests and the `mcp serve` CLI.
 * Caller owns lifecycle via close().
 */
async function startMcpServer(options = {}) {
  const {
    host = "127.0.0.1",
    port = 8790,
    token: providedToken = "",
    trackerDir,
    home = os.homedir(),
    queuePath,
    env = process.env,
    platform = process.platform,
    deps = {},
    logger = console,
  } = options;

  const token = typeof providedToken === "string" ? providedToken.trim() : "";
  const resolvedHome = home;
  const resolvedTrackerDir = trackerDir || path.join(resolvedHome, ".tokentracker", "tracker");
  const resolvedQueuePath = queuePath || path.join(resolvedTrackerDir, "queue.jsonl");

  const loopbackBind = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!loopbackBind && !token) {
    throw new Error("Refusing to bind the MCP server to a non-loopback host without a bearer token (set TOKENTRACKER_MCP_TOKEN).");
  }

  const tools = createToolHandlers({
    deps,
    trackerDir: resolvedTrackerDir,
    queuePath: resolvedQueuePath,
    home: resolvedHome,
    env,
    platform,
  });
  const handler = createMcpHttpHandler({ token, tools });

  const server = http.createServer((req, res) => {
    let requestUrl;
    try {
      // Parse the request target against a fixed base. The Host header is
      // validated separately so a malformed header can never throw out of the
      // request listener and terminate the server.
      requestUrl = new URL(req.url || "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "Bad Request" });
      return;
    }
    // With no token, only accept loopback clients: this defeats DNS rebinding
    // when the server is reachable from a browser on the same machine.
    if (!token) {
      if (!isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackHostHeader(req.headers.host)) {
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }
    }
    handler(req, res, requestUrl).catch((error) => {
      logger.error?.("[mcp] request handler failed:", error);
      if (!res.headersSent) sendJson(res, 500, { error: "Internal error" });
      else res.end();
    });
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 30_000;

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const actualPort = server.address().port;
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const url = `http://${displayHost.includes(":") ? `[${displayHost}]` : displayHost}:${actualPort}/mcp`;
  if (!token) {
    logger.error?.("[mcp] No TOKENTRACKER_MCP_TOKEN set: local loopback clients only.");
  }

  return {
    server,
    host,
    port: actualPort,
    url,
    home: resolvedHome,
    trackerDir: resolvedTrackerDir,
    queuePath: resolvedQueuePath,
    tokenEnabled: Boolean(token),
    close: () => new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}

module.exports = {
  TOOL_DEFINITIONS,
  SERVER_NAME,
  DEFAULT_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  MANUAL_POOL_PROVIDERS,
  getRangeForPeriod,
  localDayKey,
  createToolHandlers,
  createMcpHttpHandler,
  startMcpServer,
};
