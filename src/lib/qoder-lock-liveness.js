"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

function parseProcStatFields(stat) {
  const text = String(stat || "");
  const close = text.lastIndexOf(")");
  if (close < 0) return { state: "", starttime: "" };
  const fields = text.slice(close + 2).split(" ");
  return { state: fields[0] || "", starttime: fields[19] || "" };
}

function processStateIsDead(state) {
  // Z: exited and still awaiting reaping. X/x: dead. kill(pid, 0) still
  // succeeds for a zombie, so callers must not treat it as a live owner.
  return state === "Z" || state === "X" || state === "x";
}

function readProcStarttime(pid) {
  const procPath = Number(pid) === process.pid ? "/proc/self/stat" : `/proc/${pid}/stat`;
  try {
    return parseProcStatFields(fs.readFileSync(procPath, "utf8")).starttime;
  } catch (_error) {
    return "";
  }
}

function readProcState(pid) {
  const procPath = Number(pid) === process.pid ? "/proc/self/stat" : `/proc/${pid}/stat`;
  try {
    return parseProcStatFields(fs.readFileSync(procPath, "utf8")).state;
  } catch (_error) {
    return "";
  }
}

function readProcessState(pid = process.pid) {
  if (process.platform === "linux") return readProcState(pid);
  return "";
}

function readPsStarttime(pid) {
  // macOS and other hosts without /proc: `ps -o lstart=` is unique for a
  // PID's lifetime, so a reused PID does not keep a crashed writer's lock.
  try {
    const text = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"],
      // Apple formats lstart in the process locale/timezone. Fix both so a
      // CLI and menu-bar helper compare the same start identity.
      env: { PATH: process.env.PATH || "/bin:/usr/bin", TZ: "UTC", LC_ALL: "C", LANG: "C" },
    });
    return String(text || "").trim();
  } catch (_error) {
    return "";
  }
}

function readWindowsStarttime(pid) {
  // Stock Windows `ps` is a PowerShell alias, not an executable. Launching
  // it with execFileSync would fail and leave a PID-only record.
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return "";
  try {
    const text = execFileSync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-Process -Id ${id}).StartTime.ToUniversalTime().ToString('o')`,
    ], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return String(text || "").trim();
  } catch (_error) {
    return "";
  }
}

function readProcessStarttime(pid = process.pid) {
  // Linux /proc starttime is ticks since boot; macOS ps lstart is a date;
  // Windows uses the process StartTime. Never mix formats.
  if (process.platform === "linux") return readProcStarttime(pid);
  if (process.platform === "win32") return readWindowsStarttime(pid);
  return readPsStarttime(pid);
}

function filenameSafeLockIdentity(value) {
  // Keep the full start identity in the owner record. Windows reserves
  // characters such as ':' in ISO-8601 timestamps, so the takeover
  // filename must use a sanitized token.
  const text = String(value ?? "").trim();
  return (text || "0").replace(/[^A-Za-z0-9._-]+/g, "_");
}

module.exports = {
  parseProcStatFields,
  processStateIsDead,
  readProcessState,
  readProcessStarttime,
  filenameSafeLockIdentity,
};
