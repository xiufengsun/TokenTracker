import { copy } from "./copy";
import { isNativeEmbed, notifyNative } from "./native-bridge.js";

export const RADAR_CACHE_STORAGE_KEY = "tt:reset-radar:v4";
export const RADAR_UPDATED_EVENT = "tokentracker:reset-radar-updated";
const SENT_ALERTS_KEY = "tt.resetRadarAlerts.sent.v1";

const PROVIDER_DISPLAY = {
  codex: "Codex",
  claude: "Claude",
  antigravity: "Antigravity",
};

function readSentMap() {
  if (typeof window === "undefined") return {};
  try {
    return JSON.parse(window.localStorage.getItem(SENT_ALERTS_KEY) || "{}");
  } catch {
    return {};
  }
}

function writeSentMap(map) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SENT_ALERTS_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

const VALID_STAGES = new Set(["confirmed", "rolling_out", "announced"]);

export function resolveEventStage(event, nowMs = Date.now()) {
  if (typeof event?.stage === "string" && VALID_STAGES.has(event.stage)) {
    return event.stage;
  }
  const upstream = String(event?.upstream_status || "").trim().toLowerCase();
  if (upstream === "completed" || upstream === "confirmed" || upstream === "resolved") {
    return "confirmed";
  }
  if (upstream === "in_progress" || upstream === "rolling_out" || upstream === "active") {
    return "rolling_out";
  }
  if (typeof event?.effective_at === "string" && event.effective_at.trim()) {
    const effectiveMs = Date.parse(event.effective_at);
    if (Number.isFinite(effectiveMs) && nowMs >= effectiveMs) {
      return "rolling_out";
    }
  }
  return "announced";
}

function isActiveRadarEvent(event, nowMs = Date.now()) {
  if (!event || typeof event !== "object") return false;
  if (typeof event.expires_at === "string" && event.expires_at.trim()) {
    const expiresMs = Date.parse(event.expires_at);
    if (Number.isFinite(expiresMs) && nowMs > expiresMs) {
      return false;
    }
  }
  return true;
}

export function readCachedResetRadarSignalCount(nowMs = Date.now()) {
  if (typeof window === "undefined") return 0;
  try {
    const raw = window.localStorage.getItem(RADAR_CACHE_STORAGE_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.events)) return 0;
    return parsed.events.filter((ev) => isActiveRadarEvent(ev, nowMs)).length;
  } catch {
    return 0;
  }
}

export function dispatchResetRadarUpdated(payload) {
  if (typeof window === "undefined") return;
  const nowMs = Date.now();
  const activeCount = Array.isArray(payload?.events)
    ? payload.events.filter((ev) => isActiveRadarEvent(ev, nowMs)).length
    : 0;
  window.dispatchEvent(
    new CustomEvent(RADAR_UPDATED_EVENT, { detail: { activeCount } }),
  );
}

export function sendWebResetRadarAlerts(events) {
  // Inside TokenTracker macOS native embed, the native background poller owns
  // system notification delivery so alerts also fire when the window is closed
  // and never double-fire.
  if (isNativeEmbed()) return 0;
  if (!Array.isArray(events) || events.length === 0) return 0;

  const sent = readSentMap();
  const nowMs = Date.now();
  let deliveredCount = 0;

  for (const event of events) {
    if (!event?.id || !isActiveRadarEvent(event, nowMs)) continue;
    const stage = resolveEventStage(event, nowMs);
    const slotKey = `${event.id}:${stage}`;
    if (sent[slotKey]) continue;

    const provider = PROVIDER_DISPLAY[event.provider] || "Codex";
    const title = copy("radar.alert.title", { provider });
    const body =
      stage === "confirmed"
        ? copy("radar.alert.body_confirmed", { provider })
        : stage === "rolling_out"
          ? copy("radar.alert.body_rolling", { provider })
          : copy("radar.alert.body_announced", { provider });

    let delivered = notifyNative({ title, body, id: slotKey });
    if (!delivered && typeof Notification !== "undefined" && Notification.permission === "granted") {
      try {
        new Notification(title, { body, tag: slotKey });
        delivered = true;
      } catch {
        delivered = false;
      }
    }
    if (delivered) {
      sent[slotKey] = nowMs;
      deliveredCount += 1;
    }
  }

  if (deliveredCount > 0) {
    const cutoff = Date.now() - 7 * 86400_000;
    const pruned = Object.fromEntries(
      Object.entries(sent)
        .filter(([, ts]) => Number(ts) >= cutoff)
        .slice(-100),
    );
    writeSentMap(pruned);
  }
  return deliveredCount;
}
