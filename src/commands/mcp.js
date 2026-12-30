"use strict";

const path = require("node:path");
const { resolveTrackerPaths } = require("../lib/tracker-paths");
const { ensurePricingLoaded } = require("../lib/pricing");
const { startMcpServer } = require("../lib/mcp-server");
const {
  MANUAL_POOL_PROVIDERS,
  readManualLimits,
  setManualLimit,
  removeManualLimit,
} = require("../lib/manual-limits");

const DEFAULT_PORT = 8790;
const DEFAULT_HOST = "127.0.0.1";

function parseFlags(args, { valueFlags = [], booleanFlags = [] } = {}) {
  const values = {};
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (booleanFlags.includes(name)) {
        if (eq >= 0) throw new Error(`Option --${name} does not take a value.`);
        flags[name] = true;
        continue;
      }
      if (!valueFlags.includes(name)) throw new Error(`Unknown option: --${name}`);
      let value;
      if (eq >= 0) value = arg.slice(eq + 1);
      else {
        if (i + 1 >= args.length) throw new Error(`Missing value for --${name}`);
        value = args[i + 1];
        i += 1;
      }
      values[name] = value;
      continue;
    }
    positional.push(arg);
  }
  return { values, flags, positional };
}

function printMcpHelp() {
  process.stdout.write([
    "TokenTracker MCP server (read-only)",
    "",
    "Usage:",
    "  npx tokentracker mcp serve [--port 8790] [--host 127.0.0.1] [--token <token>]",
    "  npx tokentracker mcp manual set <muse|chatgpt|dots> --remaining <n> [--limit <n>] [--used <n>]",
    "      [--unit <unit>] [--plan-label <label>] [--reset-at <ISO>] [--captured-at <ISO>] [--note <text>]",
    "  npx tokentracker mcp manual list",
    "  npx tokentracker mcp manual remove <muse|chatgpt|dots>",
    "",
    "Tools exposed over Streamable HTTP at POST /mcp:",
    "  get_usage_limits   remaining quota windows per AI pool (OpenKodo, Command Code, Codex, ...)",
    "  get_usage_summary  token totals and USD cost for a period or explicit local dates",
    "",
    "Auth: set TOKENTRACKER_MCP_TOKEN (or --token) to require Authorization: Bearer <token>.",
    "Without a token the server accepts loopback clients only.",
    "Manual readings for Muse / ChatGPT / Dots are stored in ~/.tokentracker/tracker/manual-limits.json.",
    "",
  ].join("\n"));
}

async function cmdMcpServe(args) {
  const { values, flags } = parseFlags(args, {
    valueFlags: ["port", "host", "token"],
    booleanFlags: ["help"],
  });
  if (flags.help) {
    printMcpHelp();
    return;
  }
  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port: ${values.port}`);
  }
  const host = values.host || DEFAULT_HOST;
  const token = values.token !== undefined ? values.token : (process.env.TOKENTRACKER_MCP_TOKEN || "");
  const paths = await resolveTrackerPaths();
  const queuePath = path.join(paths.trackerDir, "queue.jsonl");

  // Upgrade pricing from disk cache / upstream in the background, exactly like
  // `serve`; the bundled seed snapshot already makes costs available.
  ensurePricingLoaded({ cachePath: path.join(paths.cacheDir, "pricing.json") }).catch(
    (error) => process.stderr.write(`Pricing refresh warning: ${error?.message || error}\n`),
  );

  const started = await startMcpServer({
    host,
    port,
    token,
    trackerDir: paths.trackerDir,
    queuePath,
    logger: console,
  });

  process.stdout.write([
    `TokenTracker MCP server listening on ${started.url}`,
    `  tools: get_usage_limits, get_usage_summary (read-only)`,
    `  auth: ${started.tokenEnabled ? "Bearer token required" : "loopback only (set TOKENTRACKER_MCP_TOKEN to require a token)"}`,
    `  queue: ${started.queuePath}`,
    "  Press Ctrl+C to stop.",
    "",
  ].join("\n"));

  await new Promise((resolve) => {
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      started.close().then(resolve, resolve);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    started.server.once("close", resolve);
  });
}

function cmdMcpManual(args) {
  const [action, ...rest] = args;
  if (!action || action === "help" || action === "--help" || action === "-h") {
    printMcpHelp();
    return;
  }
  if (action === "list") {
    const { values, flags } = parseFlags(rest, { booleanFlags: ["help"] });
    if (flags.help) {
      printMcpHelp();
      return;
    }
    if (values && Object.keys(values).length) throw new Error("manual list takes no options.");
    return resolveTrackerPaths().then((paths) => {
      const { providers } = readManualLimits({ trackerDir: paths.trackerDir });
      process.stdout.write(`${JSON.stringify({ providers }, null, 2)}\n`);
    });
  }
  if (action === "set") {
    const { values, flags, positional } = parseFlags(rest, {
      valueFlags: ["remaining", "limit", "used", "unit", "plan-label", "reset-at", "captured-at", "note"],
      booleanFlags: ["help"],
    });
    if (flags.help) {
      printMcpHelp();
      return;
    }
    const provider = positional[0];
    if (!provider) throw new Error(`manual set requires a provider (${MANUAL_POOL_PROVIDERS.join(", ")}).`);
    if (positional.length > 1) throw new Error(`Unexpected argument: ${positional[1]}`);
    return resolveTrackerPaths().then((paths) => {
      const entry = setManualLimit({
        trackerDir: paths.trackerDir,
        provider,
        remaining: values.remaining,
        limit: values.limit,
        used: values.used,
        unit: values.unit,
        plan_label: values["plan-label"],
        reset_at: values["reset-at"],
        captured_at: values["captured-at"],
        note: values.note,
      });
      process.stdout.write(`${JSON.stringify(entry, null, 2)}\n`);
    });
  }
  if (action === "remove") {
    const { flags, positional } = parseFlags(rest, { booleanFlags: ["help"] });
    if (flags.help) {
      printMcpHelp();
      return;
    }
    const provider = positional[0];
    if (!provider) throw new Error(`manual remove requires a provider (${MANUAL_POOL_PROVIDERS.join(", ")}).`);
    if (positional.length > 1) throw new Error(`Unexpected argument: ${positional[1]}`);
    return resolveTrackerPaths().then((paths) => {
      const result = removeManualLimit({ trackerDir: paths.trackerDir, provider });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    });
  }
  throw new Error(`Unknown mcp manual action: ${action} (use set, list or remove)`);
}

async function cmdMcp(argv = []) {
  const [action, ...rest] = argv;
  if (!action || action === "help" || action === "--help" || action === "-h") {
    printMcpHelp();
    return;
  }
  if (action === "serve") {
    await cmdMcpServe(rest);
    return;
  }
  if (action === "manual") {
    await cmdMcpManual(rest);
    return;
  }
  throw new Error(`Unknown mcp action: ${action} (use serve or manual)`);
}

module.exports = { cmdMcp, printMcpHelp };
