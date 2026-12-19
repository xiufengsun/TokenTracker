import React, { useEffect, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { useInsforgeAuth } from "../contexts/InsforgeAuthContext.jsx";
import {
  cloudPromptRevision,
  readCloudPromptState,
  subscribeCloudPrompts,
} from "../lib/cloud-prompt-policy.js";
import { getCopyLocale } from "../lib/copy";
import { wrappedEvent } from "../lib/wrapped-events";
import { isLocalDashboardHost } from "../lib/host-mode";
import { isOfficialInsforgeInstance } from "../lib/insforge-config";
import { isNativeEmbed, isNativeWindowsApp, postNativeMessage } from "../lib/native-bridge.js";

// Build a clean owner URL. The public capability is created separately,
// only when the owner chooses to share the report.
function hostedUrl(to) {
  const target = new URL("https://www.tokentracker.cc/wrapped");
  const params = new URL(to, target).searchParams;
  const year = params.get("year");
  if (/^(20\d\d|2100)$/.test(year)) target.searchParams.set("year", year);
  target.searchParams.set("from", params.get("from") === "achievements" ? "achievements" : "dashboard");
  if (params.get("scene") === "6") target.searchParams.set("scene", "6");
  target.searchParams.set("lang", getCopyLocale());
  return target.href;
}

export function WrappedLink({ to, onClick, ...props }) {
  const auth = useInsforgeAuth();
  useSyncExternalStore(subscribeCloudPrompts, cloudPromptRevision, () => 0);
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  useEffect(() => {
    const sync = () => setOnline(navigator.onLine !== false);
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, []);
  const signedIn = Boolean(auth?.enabled && auth?.signedIn);
  const membership = signedIn && auth?.user?.id ? readCloudPromptState(auth.user.id)?.membership : null;
  // Keep signed-out, reconnecting, offline, self-hosted, and known non-cloud
  // accounts on the local viewer; publishing a share still creates a tokentracker.cc URL.
  const canOpenHosted = signedIn && membership?.can_read_cloud !== false;
  const external = isLocalDashboardHost() && isOfficialInsforgeInstance() && online && canOpenHosted;
  const href = external ? hostedUrl(to) : null;

  function click(event) {
    onClick?.(event);
    if (event.defaultPrevented) return;
    if (href && (isNativeEmbed() || isNativeWindowsApp()) &&
        postNativeMessage({ type: "action", name: "openURL", value: href })) {
      event.preventDefault();
    }
    wrappedEvent("open", to.includes("from=achievements") ? "achievements" : "dashboard");
  }

  // Tauri routes normal external HTTPS links to the system browser.
  return href
    ? <a {...props} href={href} target="_blank" rel="noopener noreferrer" onClick={click} />
    : <Link {...props} to={to} onClick={click} />;
}
