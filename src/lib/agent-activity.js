"use strict";

// Reader twin of TokenTrackerBar/Models/AgentActivity.swift: summarizes the
// agent-activity.json that notify.cjs writes from Claude Code hooks, for the
// web pet (Windows + Linux hosts). Exposes counts and a tool name only.

const fs = require("node:fs");
const path = require("node:path");

// A session whose Stop hook never arrives (interrupt, crash) stops counting after this.
const STALE_AFTER_MS = 15 * 60 * 1000;

function summarizeAgentActivity(raw, now = Date.now()) {
  const summary = { activeSessions: 0, latestTool: null, waitingSessions: 0 };
  const sessions = raw && typeof raw.sessions === "object" ? raw.sessions : null;
  if (!sessions) return summary;
  let latestAt = -Infinity;
  for (const session of Object.values(sessions)) {
    const at = Date.parse(session?.at);
    if (session?.active !== true || !(now - at < STALE_AFTER_MS)) continue;
    summary.activeSessions += 1;
    if (session.waiting === true) summary.waitingSessions += 1;
    if (at > latestAt) {
      latestAt = at;
      summary.latestTool = typeof session.tool === "string" ? session.tool : null;
    }
  }
  return summary;
}

function readAgentActivitySummary(trackerDir, now = Date.now()) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(trackerDir, "agent-activity.json"), "utf8"));
    return summarizeAgentActivity(raw, now);
  } catch (_e) {
    return { activeSessions: 0, latestTool: null, waitingSessions: 0 };
  }
}

module.exports = { readAgentActivitySummary, summarizeAgentActivity };
