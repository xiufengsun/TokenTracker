const cp = require("node:child_process");
const fssync = require("node:fs");
const { promisify } = require("node:util");

const warnedSqliteReadFailures = new Set();
const DEFAULT_SQLITE_CLI_RETRY_MS = 60_000;
let defaultSqliteCliUnavailableUntil = 0;
let defaultSqliteCliError = null;

function isDebugEnabled(env = process.env) {
  const value = String((env && env.TOKENTRACKER_DEBUG) || "").toLowerCase();
  return value === "1" || value === "true";
}

function formatError(err) {
  if (!err) return "unknown error";
  return err && err.message ? err.message : String(err);
}

function warnSqliteUnavailable({ dbPath, label, cliError, nodeSqliteError, env, stderr }) {
  const key = `${label || "SQLite"}:${dbPath || ""}`;
  if (warnedSqliteReadFailures.has(key)) return;
  warnedSqliteReadFailures.add(key);

  const out = stderr && typeof stderr.write === "function" ? stderr : process.stderr;
  const displayLabel = label || "local";
  out.write(
    `[tokentracker] Cannot read ${displayLabel} SQLite database. Install sqlite3 CLI and add it to PATH, or use Node.js 22+ with node:sqlite support. Path: ${dbPath}\n`,
  );
  if (isDebugEnabled(env)) {
    out.write(`[tokentracker] sqlite3 CLI failed: ${formatError(cliError)}\n`);
    out.write(`[tokentracker] node:sqlite failed: ${formatError(nodeSqliteError)}\n`);
  }
}

function readSqliteRowsWithCli(dbPath, sql, { execFileSync, timeout, maxBuffer, readOnly }) {
  const args = readOnly ? ["-readonly", "-json", dbPath, sql] : ["-json", dbPath, sql];
  const raw = execFileSync("sqlite3", args, {
    windowsHide: true,
    encoding: "utf8",
    maxBuffer,
    timeout,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (!raw || !raw.trim()) return [];
  const rows = JSON.parse(raw);
  return Array.isArray(rows) ? rows : [];
}

function isSqliteCliUnavailable(err) {
  const message = formatError(err).toLowerCase();
  return (
    err?.code === "ENOENT" ||
    message.includes("spawn sqlite3 enoent") ||
    message.includes("sqlite3 enoent") ||
    message.includes("not recognized as an internal or external command")
  );
}

function isNodeSqliteUnavailable(err) {
  const message = formatError(err).toLowerCase();
  return (
    message.includes("no such built-in module") ||
    message.includes("cannot find module 'node:sqlite'") ||
    message.includes('cannot find module "node:sqlite"') ||
    message.includes("node:sqlite databasesync is unavailable")
  );
}

function readSqliteRowsWithNode(dbPath, sql, { requireFn, consumeRows }) {
  const { DatabaseSync } = requireFn("node:sqlite");
  if (typeof DatabaseSync !== "function") {
    throw new Error("node:sqlite DatabaseSync is unavailable");
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const statement = db.prepare(sql);
    // Some callers can consume the result inside the read transaction. Avoid
    // retaining both a large raw SQLite result and its parsed representation.
    if (consumeRows) return consumeRows(statement.iterate ? statement.iterate() : statement.all());
    const rows = statement.all();
    return Array.isArray(rows) ? rows : [];
  } finally {
    db.close();
  }
}

function readSqliteJsonRows(dbPath, sql, options = {}) {
  if (!dbPath || !sql) return [];
  try {
    if (!fssync.existsSync(dbPath)) return [];
  } catch (_e) {
    return [];
  }
  const hasCustomExecFileSync = typeof options.execFileSync === "function";
  const execFileSync = hasCustomExecFileSync ? options.execFileSync : cp.execFileSync;
  const requireFn = options.requireFn || require;
  const env = options.env || process.env;
  const timeout = Number.isFinite(options.timeout) ? options.timeout : 30_000;
  const maxBuffer = Number.isFinite(options.maxBuffer) ? options.maxBuffer : 50 * 1024 * 1024;
  const label = options.label || "local";

  let cliError = null;
  let skippedCliFromCache = false;
  if (!hasCustomExecFileSync && defaultSqliteCliUnavailableUntil > Date.now()) {
    skippedCliFromCache = true;
    cliError = defaultSqliteCliError || Object.assign(new Error("spawn sqlite3 ENOENT"), { code: "ENOENT" });
  } else {
    try {
      const rows = readSqliteRowsWithCli(dbPath, sql, { execFileSync, timeout, maxBuffer, readOnly: Boolean(options.readOnly) });
      if (!hasCustomExecFileSync) {
        defaultSqliteCliUnavailableUntil = 0;
        defaultSqliteCliError = null;
      }
      return options.consumeRows ? options.consumeRows(rows) : rows;
    } catch (err) {
      cliError = err;
      if (!hasCustomExecFileSync && isSqliteCliUnavailable(err)) {
        defaultSqliteCliUnavailableUntil = Date.now() + DEFAULT_SQLITE_CLI_RETRY_MS;
        defaultSqliteCliError = err;
      }
    }
  }

  let nodeSqliteError = null;
  try {
    return readSqliteRowsWithNode(dbPath, sql, { requireFn, consumeRows: options.consumeRows });
  } catch (err) {
    nodeSqliteError = err;
  }

  if (skippedCliFromCache && !hasCustomExecFileSync) {
    try {
      const rows = readSqliteRowsWithCli(dbPath, sql, { execFileSync, timeout, maxBuffer, readOnly: Boolean(options.readOnly) });
      defaultSqliteCliUnavailableUntil = 0;
      defaultSqliteCliError = null;
      return options.consumeRows ? options.consumeRows(rows) : rows;
    } catch (err) {
      cliError = err;
      if (isSqliteCliUnavailable(err)) {
        defaultSqliteCliUnavailableUntil = Date.now() + DEFAULT_SQLITE_CLI_RETRY_MS;
        defaultSqliteCliError = err;
      } else {
        defaultSqliteCliUnavailableUntil = 0;
        defaultSqliteCliError = null;
      }
    }
  }

  if (isSqliteCliUnavailable(cliError) && isNodeSqliteUnavailable(nodeSqliteError)) {
    warnSqliteUnavailable({
      dbPath,
      label,
      cliError,
      nodeSqliteError,
      env,
      stderr: options.stderr,
    });
  }
  if (options.throwOnReadFailure) {
    const err = new Error(
      `Cannot read ${label} SQLite database at ${dbPath}: ${formatError(cliError)}; ${formatError(nodeSqliteError)}`,
    );
    err.cliError = cliError;
    err.nodeSqliteError = nodeSqliteError;
    throw err;
  }
  return [];
}

async function readSqliteRowsWithCliAsync(dbPath, sql, { execFile, timeout, maxBuffer, readOnly }) {
  const args = readOnly ? ["-readonly", "-json", dbPath, sql] : ["-json", dbPath, sql];
  const { stdout } = await execFile("sqlite3", args, {
    windowsHide: true,
    encoding: "utf8",
    maxBuffer,
    timeout,
  });
  if (!stdout || !stdout.trim()) return [];
  const rows = JSON.parse(stdout);
  return Array.isArray(rows) ? rows : [];
}

// Async twin of readSqliteJsonRows for hot paths that must not block the event
// loop (e.g. the usage-limits poll — see the "limits 路径 spawnSync 冻结全端点"
// lesson). The CLI path runs via async execFile; the node:sqlite fallback is
// synchronous (no async API exists), but it only runs when the sqlite3 CLI is
// absent — uncommon on macOS/Linux, where the async path keeps the loop free.
async function readSqliteJsonRowsAsync(dbPath, sql, options = {}) {
  if (!dbPath || !sql) return [];
  try {
    if (!fssync.existsSync(dbPath)) return [];
  } catch (_e) {
    return [];
  }
  const hasCustomExecFile = typeof options.execFile === "function";
  const execFile = hasCustomExecFile ? options.execFile : promisify(cp.execFile);
  const requireFn = options.requireFn || require;
  const env = options.env || process.env;
  const timeout = Number.isFinite(options.timeout) ? options.timeout : 30_000;
  const maxBuffer = Number.isFinite(options.maxBuffer) ? options.maxBuffer : 50 * 1024 * 1024;
  const label = options.label || "local";

  let cliError = null;
  let skippedCliFromCache = false;
  if (!hasCustomExecFile && defaultSqliteCliUnavailableUntil > Date.now()) {
    skippedCliFromCache = true;
    cliError = defaultSqliteCliError || Object.assign(new Error("spawn sqlite3 ENOENT"), { code: "ENOENT" });
  } else {
    try {
      const rows = await readSqliteRowsWithCliAsync(dbPath, sql, { execFile, timeout, maxBuffer, readOnly: Boolean(options.readOnly) });
      if (!hasCustomExecFile) {
        defaultSqliteCliUnavailableUntil = 0;
        defaultSqliteCliError = null;
      }
      return rows;
    } catch (err) {
      cliError = err;
      if (!hasCustomExecFile && isSqliteCliUnavailable(err)) {
        defaultSqliteCliUnavailableUntil = Date.now() + DEFAULT_SQLITE_CLI_RETRY_MS;
        defaultSqliteCliError = err;
      }
    }
  }

  let nodeSqliteError = null;
  try {
    return readSqliteRowsWithNode(dbPath, sql, { requireFn });
  } catch (err) {
    nodeSqliteError = err;
  }

  if (skippedCliFromCache && !hasCustomExecFile) {
    try {
      const rows = await readSqliteRowsWithCliAsync(dbPath, sql, { execFile, timeout, maxBuffer, readOnly: Boolean(options.readOnly) });
      defaultSqliteCliUnavailableUntil = 0;
      defaultSqliteCliError = null;
      return rows;
    } catch (err) {
      cliError = err;
      if (isSqliteCliUnavailable(err)) {
        defaultSqliteCliUnavailableUntil = Date.now() + DEFAULT_SQLITE_CLI_RETRY_MS;
        defaultSqliteCliError = err;
      } else {
        defaultSqliteCliUnavailableUntil = 0;
        defaultSqliteCliError = null;
      }
    }
  }

  if (isSqliteCliUnavailable(cliError) && isNodeSqliteUnavailable(nodeSqliteError)) {
    warnSqliteUnavailable({
      dbPath,
      label,
      cliError,
      nodeSqliteError,
      env,
      stderr: options.stderr,
    });
  }
  if (options.throwOnReadFailure) {
    const err = new Error(
      `Cannot read ${label} SQLite database at ${dbPath}: ${formatError(cliError)}; ${formatError(nodeSqliteError)}`,
    );
    err.cliError = cliError;
    err.nodeSqliteError = nodeSqliteError;
    throw err;
  }
  return [];
}

function readSqliteFirstValue(dbPath, sql, column, options = {}) {
  const rows = readSqliteJsonRows(dbPath, sql, options);
  const row = rows[0];
  if (!row || typeof row !== "object") return null;
  const key = typeof column === "string" && column.length > 0 ? column : Object.keys(row)[0];
  const value = row[key];
  return typeof value === "string" ? value.trim() : value == null ? null : String(value).trim();
}

function resetSqliteReaderWarningsForTests() {
  warnedSqliteReadFailures.clear();
  defaultSqliteCliUnavailableUntil = 0;
  defaultSqliteCliError = null;
}

module.exports = {
  readSqliteJsonRows,
  readSqliteJsonRowsAsync,
  readSqliteFirstValue,
  resetSqliteReaderWarningsForTests,
};
