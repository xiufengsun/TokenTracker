import { useCallback, useEffect, useState } from "react";
import {
  ensureNotificationPermission,
  getNotificationPermission,
  watchNotificationPermission,
} from "../lib/notification-permission.js";
import {
  isNativeEmbed,
  requestNativeSettings,
  setNativeSetting,
} from "../lib/native-bridge.js";

export const RESET_RADAR_ALERTS_PREF_KEY = "tt.resetRadarAlerts.enabled";

function readEnabled() {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(RESET_RADAR_ALERTS_PREF_KEY);
    // Default ON inside native embed so users opt out rather than missing rare resets;
    // web mode starts OFF until the user clicks the bell and grants browser permission.
    if (raw === null) return isNativeEmbed();
    return raw === "1";
  } catch {
    return false;
  }
}

export function useResetRadarAlertPrefs() {
  const [enabled, setEnabledState] = useState(readEnabled);
  const [permission, setPermission] = useState("unknown");

  useEffect(() => watchNotificationPermission(setPermission), []);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onStorage = (event) => {
      if (event.key !== RESET_RADAR_ALERTS_PREF_KEY && event.key !== null) return;
      setEnabledState(readEnabled());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    if (!isNativeEmbed()) return undefined;
    const onSettings = (event) => {
      const value = event?.detail?.resetRadarAlertsEnabled;
      if (typeof value === "boolean") {
        setEnabledState(value);
        try {
          window.localStorage.setItem(RESET_RADAR_ALERTS_PREF_KEY, value ? "1" : "0");
        } catch {
          // Ignore storage errors.
        }
      }
    };
    window.addEventListener("native:settings", onSettings);
    requestNativeSettings();
    return () => window.removeEventListener("native:settings", onSettings);
  }, []);

  const setEnabled = useCallback(async (next) => {
    const value = Boolean(next);
    if (value) {
      await ensureNotificationPermission();
      setPermission(getNotificationPermission());
    }
    try {
      window.localStorage.setItem(RESET_RADAR_ALERTS_PREF_KEY, value ? "1" : "0");
    } catch {
      // Ignore storage errors.
    }
    if (isNativeEmbed()) {
      setNativeSetting("resetRadarAlertsEnabled", value);
    }
    setEnabledState(value);
  }, []);

  return { enabled, setEnabled, permissionBlocked: permission === "denied" };
}
