import taxonomy from "../../../src/lib/wrapped-events.json";
import { safeGetItem, safeSetItem } from "./safe-browser";
import { CLOUDFLARE_API_URL } from "./insforge-deployment-config.mjs";

const WEEK = 7 * 86400 * 1000;
const TOUCH = "tt.wrapped.entry.v1";
const SIGNUP = "tt.wrapped.signup.v1";
let send;
let pending = [];
let surface;
let pendingUser;

// Keep the first acquisition click across a new tab, OAuth and redirects.
// Neither account identifiers nor the share capability belong in attribution.
function touch(now) {
  try {
    const item = JSON.parse(safeGetItem(TOUCH));
    if (["share", "homepage"].includes(item?.source) && Number.isFinite(item.at)
      && now >= item.at && now - item.at < WEEK) return item;
  } catch { /* Storage is optional. */ }
  return null;
}

export function wrappedEvent(action, source, now = Date.now()) {
  if (!taxonomy.actions.includes(action) || (source && !taxonomy.sources.includes(source))) return;
  if (!send) {
    if (pending && pending.length < 16) pending.push([action, source, now]);
    return;
  }
  const entry = touch(now);
  if ((action === "create_click" || action === "download_click") && !entry &&
      ["share", "homepage"].includes(source)) {
    try { safeSetItem(TOUCH, JSON.stringify({ at: now, source })); } catch { /* No attribution storage. */ }
  }
  const channel = source || entry?.source || (surface === "web" ? "direct" : "dashboard");
  try { send({ action, source: channel, shell: surface }); } catch { /* Never block navigation. */ }
}

export function wrappedGithubClick() {
  if (!send) return;
  const entry = touch(Date.now());
  if (entry) wrappedEvent("github_click", entry.source);
}

export function wrappedDownloadClick() {
  wrappedEvent("download_click", touch(Date.now())?.source || "homepage");
}

export function wrappedSignup(user) {
  // Compare creation time locally. Never send the user object or its timestamps.
  const created = Date.parse(user?.createdAt || user?.created_at);
  if (user?.emailVerified === false || !Number.isFinite(created)) return;
  if (!send) {
    if (pending) pendingUser = created;
    return;
  }
  checkSignup(created);
}

function checkSignup(created) {
  const now = Date.now();
  const entry = touch(now);
  if (!entry || created < entry.at || created > now + 60000) return;
  try {
    if (safeGetItem(SIGNUP) === String(entry.at)) return;
    if (safeSetItem(SIGNUP, String(entry.at))) wrappedEvent("signup", entry.source);
  } catch { /* No persistent marker means no reliable conversion. */ }
}

export function enableWrappedEvents(shell, capture) {
  if (send || !taxonomy.shells.includes(shell)) return;
  surface = shell;
  send = capture;
  const queue = pending;
  pending = null;
  for (const args of queue) wrappedEvent(...args);
  if (pendingUser) checkSignup(pendingUser);
  pendingUser = null;
}

// Only allow messages from the active recap frame. The public reader runs
// in a sandbox with an opaque origin. Ignore all fields except the action.
export function listenToFilm(frame, shared, entrySource) {
  const allowed = ["complete", "github_click", "poster", "badge", "html"];
  if (shared) allowed.push("create_click");
  else allowed.push("share_create", "share_update", "share_copy", "share_revoke");
  const channel = shared ? "share" : (entrySource === "dashboard" || entrySource === "achievements" ? entrySource : undefined);
  function receive(event) {
    if (!frame.contentWindow || event.source !== frame.contentWindow ||
        event.origin !== (shared ? "null" : location.origin)) return;
    const action = event.data?.ttWrapped;
    if (allowed.includes(action)) wrappedEvent(action, channel);
  }
  window.addEventListener("message", receive);
  return () => window.removeEventListener("message", receive);
}

export function anonymousCapture(host, key) {
  // No analytics SDK on a public capability URL. Send only enum values, with
  // no referrer, cookies, account, path, share ID or persistent identifier.
  return ({ action, source, shell }) => {
    const post = (url, payload) => {
      void fetch(url, { method: "POST", body: JSON.stringify(payload), keepalive: true,
        credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
        headers: { "Content-Type": "text/plain;charset=UTF-8" } }).catch(() => {});
    };
    post(CLOUDFLARE_API_URL + "/functions/tokentracker-wrapped-event", { action, source, shell });
    post(host + "/i/v0/e/", {
      api_key: key, distinct_id: "wrapped-aggregate-" + shell, event: "wrapped_" + action,
      properties: { source, shell, $process_person_profile: false, $geoip_disable: true },
    });
  };
}
