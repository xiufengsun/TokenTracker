import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocale } from "../hooks/useLocale.js";
import { useNativeSettings } from "../hooks/use-native-settings.js";
import { isLocalDashboardHost } from "../lib/host-mode";
import { isMockEnabled } from "../lib/mock-mode";
import { isScreenshotModeEnabled } from "../lib/screenshot-mode";
import {
  RELEASES_PAGE_URL,
  ackWhatsNew,
  fetchWhatsNew,
  isNewerVersion,
  normalizeVersion,
  readLocalSeenVersion,
  relocalizeWhatsNewEntries,
} from "../lib/whats-new.js";
import { WhatsNewModal } from "../ui/components/WhatsNewModal.jsx";
import { WrappedAnnouncement } from "./WrappedAnnouncement.jsx";

const NATIVE_SETTINGS_WAIT_MS = 1200;

/**
 * Automatic post-update changelog notice.
 *
 * Checks the local CLI endpoint once on dashboard boot:
 * - Fresh installs silently record the current version without interrupting onboarding.
 * - Upgrades compare the current version against the persisted `whatsNewSeenVersion`
 *   in `~/.tokentracker/tracker/config.json` and open `WhatsNewModal` with every
 *   version's notes since the last seen version.
 * - Closing the modal persists the seen watermark so the notice appears once per upgrade.
 */
export function WhatsNewNotice({ publicMode = false, announceWrapped = false } = {}) {
  const { resolvedLocale } = useLocale();
  const { available: nativeAvailable, settings: nativeSettings } = useNativeSettings();
  const [nativeSettled, setNativeSettled] = useState(!nativeAvailable);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const [checked, setChecked] = useState(false);
  const checkedRef = useRef(false);

  useEffect(() => {
    if (!nativeAvailable || nativeSettings !== null) {
      setNativeSettled(true);
      return undefined;
    }
    const timer = setTimeout(() => setNativeSettled(true), NATIVE_SETTINGS_WAIT_MS);
    return () => clearTimeout(timer);
  }, [nativeAvailable, nativeSettings]);

  const fallbackVersion = normalizeVersion(import.meta.env?.VITE_APP_VERSION || "");
  const resolvedVersion =
    normalizeVersion(nativeSettings?.version) || fallbackVersion;
  const launchedAfterUpdate = Boolean(nativeSettings?.launchedAfterUpdate);

  useEffect(() => {
    if (publicMode || !nativeSettled || checkedRef.current) return;
    if (typeof window === "undefined") return;
    if (!isLocalDashboardHost() || isMockEnabled() || isScreenshotModeEnabled(window.location.search)) {
      return;
    }

    checkedRef.current = true;
    let cancelled = false;
    let completed = false;

    (async () => {
      const data = await fetchWhatsNew({
        mode: "since",
        currentVersion: resolvedVersion,
        locale: resolvedLocale,
        force: launchedAfterUpdate,
        useLocalApi: true,
      });
      if (cancelled) return;
      completed = true;
      setChecked(true);

      const effectiveVersion = data.currentVersion || resolvedVersion;
      if (!effectiveVersion) return;

      if (data.isFreshInstall && !launchedAfterUpdate) {
        void ackWhatsNew(effectiveVersion, { useLocalApi: true });
        return;
      }

      if (!data.shouldPrompt) return;

      // Avoid repeating inside the same origin after dismissal even if a backend
      // ack failed transiently or the native host keeps `launchedAfterUpdate` set.
      const localSeen = readLocalSeenVersion();
      if (localSeen && !isNewerVersion(effectiveVersion, localSeen)) {
        return;
      }

      if (data.entries.length === 0 && !launchedAfterUpdate) {
        if (!data.fetchError && !data.incomplete) {
          void ackWhatsNew(effectiveVersion, { useLocalApi: true });
        }
        return;
      }

      setShown({
        entries: data.entries,
        updatedTo: effectiveVersion,
        since: data.seenVersion || "",
        releasesUrl: data.releasesUrl || RELEASES_PAGE_URL,
        fetchError: data.fetchError,
      });
      setOpen(true);
    })();

    return () => {
      cancelled = true;
      if (!completed) {
        checkedRef.current = false;
      }
    };
  }, [publicMode, nativeSettled, resolvedVersion, launchedAfterUpdate]);

  const handleClose = useCallback(() => {
    setOpen(false);
    if (shown?.updatedTo) {
      void ackWhatsNew(shown.updatedTo, { useLocalApi: true });
    }
  }, [shown?.updatedTo]);

  const handleRetry = useCallback(async () => {
    if (!shown?.updatedTo || retrying) return;
    setRetrying(true);
    try {
      const data = await fetchWhatsNew({
        mode: "since",
        currentVersion: shown.updatedTo,
        locale: resolvedLocale,
        force: true,
        refresh: true,
        useLocalApi: true,
      });
      setShown((prev) =>
        prev
          ? {
              ...prev,
              entries: data.entries,
              since: !data.fetchError && data.seenVersion ? data.seenVersion : prev.since,
              releasesUrl: data.releasesUrl || prev.releasesUrl,
              fetchError: data.fetchError,
            }
          : prev,
      );
    } finally {
      setRetrying(false);
    }
  }, [shown?.updatedTo, retrying, resolvedLocale]);

  const localizedEntries = useMemo(() => {
    return relocalizeWhatsNewEntries(shown?.entries || [], resolvedLocale);
  }, [shown?.entries, resolvedLocale]);

  // A launch on an upgrade gets a single dialog, with Wrapped inside it.
  const announcement = announceWrapped && (checked || !isLocalDashboardHost()) && !publicMode ? (
    <WrappedAnnouncement inline={Boolean(shown)} onReview={shown ? handleClose : undefined} />
  ) : null;
  if (!shown) {
    return announcement;
  }

  return (
    <WhatsNewModal
      feature={open ? announcement : null}
      open={open}
      onClose={handleClose}
      entries={localizedEntries}
      updatedTo={shown.updatedTo}
      since={shown.since}
      currentVersion={shown.updatedTo}
      releasesUrl={shown.releasesUrl}
      loading={retrying}
      fetchError={shown.fetchError}
      onRetry={handleRetry}
    />
  );
}
