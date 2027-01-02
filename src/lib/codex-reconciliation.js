"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");
const { commonGlobalBinDirectories, resolvedCliEnvironment, statBinaryInDirs } = require("./command-runner");
const { uploadTimestamp } = require("./upload-queue");

function codexCommand() {
  const dirs = [
    ...(process.env.PATH || "").split(path.delimiter).filter((dir) => path.isAbsolute(dir)),
    ...commonGlobalBinDirectories(),
  ];
  // Never pass a Windows npm shim through a shell. Run its JS entry point directly.
  if (process.platform === "win32") {
    for (const dir of dirs) {
      const exe = statBinaryInDirs("codex.exe", [dir]);
      if (exe) return [exe];
      const entry = statBinaryInDirs("node_modules/@openai/codex/bin/codex.js", [dir]);
      if (entry) return [process.execPath, entry];
    }
    return null;
  }
  const binary = statBinaryInDirs("codex", dirs);
  return binary ? [binary] : null;
}

// Only project the documented daily counts. Never return RPC errors or diagnostics.
function readCodexDays({ command = codexCommand(), launch = spawn, timeout = 10000 } = {}) {
  if (!command) return Promise.resolve({ error: "missing" });
  return new Promise((resolve) => {
    const [binary, ...args] = command;
    const child = launch(binary, [...args, "app-server"], {
      env: resolvedCliEnvironment(binary),
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let finished = false;
    let initialized = false;
    let buffer = "";
    let bytes = 0;
    const timer = setTimeout(() => finish({ error: "timeout" }), timeout);
    function finish(value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
      resolve(value);
    }
    const fail = () => finish({ error: "unavailable" });
    const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
    child.on("error", fail);
    child.on("close", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (finished) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) return fail();
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { return fail(); }
        if (msg?.method || msg?.id !== (initialized ? 2 : 1)) continue;
        if (msg.error || !msg.result) return fail();
        if (!initialized) {
          initialized = true;
          send({ method: "initialized" });
          send({ id: 2, method: "account/usage/read", params: null });
          continue;
        }
        const days = msg.result.dailyUsageBuckets;
        // Empty or null official buckets still leave local days visible; the
        // dashboard disables subtraction when the account total is missing.
        if (days == null || (Array.isArray(days) && days.length === 0)) {
          return finish({ counts: new Map() });
        }
        if (!Array.isArray(days)) return fail();
        const counts = new Map();
        for (const day of days) {
          const { startDate, tokens } = day || {};
          if (typeof startDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
              !Number.isFinite(Date.parse(startDate)) || new Date(startDate).toISOString().slice(0, 10) !== startDate ||
              !Number.isSafeInteger(tokens) || tokens < 0 || counts.has(startDate)) return fail();
          counts.set(startDate, tokens);
        }
        return finish({ counts });
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "tokentracker", version: "1.0.0" } } });
  });
}

// readQueueData has already selected the latest snapshot per source/model/half-hour.
function dailyTotals(rows, counts, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const local = new Map();
  for (const row of rows) {
    // `_ttsync` marks legacy merged rows without device provenance. Local usage
    // transfer already refuses to export them as this device's snapshot.
    if (row.source !== "codex" || Object.hasOwn(row, "_ttsync")) continue;
    // Match upload-queue.js: timezone-less hour_start values are UTC, not local.
    const stamp = uploadTimestamp(row.hour_start);
    if (!stamp) continue;
    const day = stamp.slice(0, 10);
    const total = (local.get(day) ?? 0) + row.total_tokens;
    local.set(day, Number.isSafeInteger(row.total_tokens) && row.total_tokens >= 0 &&
      Number.isSafeInteger(total) ? total : NaN);
  }
  const dates = new Set([...counts.keys(), ...local.keys()]);
  return [...dates].sort().reverse().map((day) => ({
    day,
    complete: day < today,
    official: counts.get(day) ?? null,
    ...(local.has(day) && !Number.isFinite(local.get(day)) ? { invalidLocal: true } : {}),
    local: Number.isFinite(local.get(day)) ? local.get(day) : null,
  }));
}

module.exports = { readCodexDays, dailyTotals };
