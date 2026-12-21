import React from "react";
import { Link } from "react-router-dom";
import { getCopyLocale } from "../lib/copy";
import { wrappedEvent } from "../lib/wrapped-events";
import { isProductionHost } from "../lib/host-mode";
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
  // Always open the hosted web recap outside tokentracker.cc so desktop and
  // CLI users never fall back to a stale built-in viewer.
  const external = typeof window === "undefined" || !isProductionHost(window.location?.hostname ?? "");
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
