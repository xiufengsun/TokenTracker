import React from "react";
import { Link, useNavigate } from "react-router-dom";
import { useWrappedSource } from "../hooks/use-wrapped-report";
import { getCopyLocale } from "../lib/copy";
import { wrappedEvent } from "../lib/wrapped-events";
import { isLoopbackHostname } from "../lib/host-mode";
import {
  isNativeEmbed,
  isNativeLinuxApp,
  isNativeWindowsApp,
  postNativeMessage,
} from "../lib/native-bridge.js";

// A WebView and the system browser can have different sign-in states.
// Pass only the requested view and scope, never the host page's query.
function browserTarget(to, scope) {
  if (scope !== "account" && scope !== "local") return null;
  if (!isLoopbackHostname(window.location.hostname)) return null;
  const target = new URL("/wrapped", window.location.origin);
  const params = new URL(to, target).searchParams;
  const year = params.get("year");
  if (/^(20\d\d|2100)$/.test(year)) target.searchParams.set("year", year);
  target.searchParams.set("from", params.get("from") === "achievements" ? "achievements" : "dashboard");
  if (params.get("scene") === "6") target.searchParams.set("scene", "6");
  target.searchParams.set("lang", getCopyLocale());
  target.searchParams.set("scope", scope);
  return target;
}

function NativeWrappedLink({ to, onClick, ...props }) {
  const { scope } = useWrappedSource();
  const navigate = useNavigate();

  function open(event) {
    onClick?.(event);
    if (event.defaultPrevented) return;
    const target = browserTarget(to, scope);
    if (!target) return;
    if (isNativeLinuxApp()) {
      // Keep the click synchronous. Older Linux clients reject this command.
      try {
        const opened = window.__TAURI_INTERNALS__.invoke("open_wrapped", {
          query: target.searchParams.toString(),
        });
        Promise.resolve(opened).catch(() => navigate(to));
        event.preventDefault();
      } catch {
        // Let the original router link open in the app.
      }
    } else if (postNativeMessage({ type: "action", name: "openURL", value: target.href })) {
      event.preventDefault();
    }
  }

  return <Link {...props} to={to} onClick={open} />;
}

export function WrappedLink({ onClick, ...props }) {
  const click = event => {
    onClick?.(event);
    if (!event.defaultPrevented) wrappedEvent("open", props.to.includes("from=achievements") ? "achievements" : "dashboard");
  };
  return isNativeEmbed() || isNativeWindowsApp() || isNativeLinuxApp()
    ? <NativeWrappedLink {...props} onClick={click} />
    : <Link {...props} onClick={click} />;
}
