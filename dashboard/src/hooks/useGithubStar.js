import { useCallback, useEffect, useRef, useState } from "react";
import { clearLocalApiAuthToken, getLocalApiAuthHeaders } from "../lib/local-api-auth";
import { isNativeApp } from "../lib/native-bridge.js";
import { shouldFetchGithubStars } from "../ui/dashboard/util/should-fetch-github-stars.js";

const DEFAULT_REPO = "xiufengsun/TokenTracker";
const STAR_SYNC_EVENT = "tokentracker:github-star-updated";

// Monotonic sequence incremented whenever any instance applies/broadcasts a star
// update so a slower in-flight status load cannot overwrite a newer result.
let globalStarSyncSeq = 0;
// The local mutation is available only for DEFAULT_REPO. Keep one shared
// flight so a second control cannot issue a duplicate write or fallback.
let starInFlight = false;

function readPrefersReducedMotion() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function readScreenshotCapture() {
  return (
    typeof document !== "undefined" &&
    (document.documentElement?.classList.contains("screenshot-capture") ||
      document.body?.classList.contains("screenshot-capture"))
  );
}

function openExternalRepo(url) {
  if (typeof window === "undefined" || typeof window.open !== "function") return false;
  // Omit the `noopener` feature string so browsers return the WindowProxy when
  // the popup succeeds (HTML spec requires `noopener` to always return null),
  // then sever `opener` immediately.
  const popup = window.open(url, "_blank");
  if (popup) {
    try {
      popup.opener = null;
    } catch (_error) {
      // Ignore cross-origin restrictions when clearing opener.
    }
    return true;
  }
  // Native shells (WKWebView/WebView2/Tauri) hand new-window requests to the OS
  // browser and intentionally return null to JavaScript.
  return isNativeApp();
}

async function fetchLocalStarStatus() {
  try {
    const response = await fetch("/api/github-star", {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) return null;
    const contentType = response.headers?.get?.("content-type") || "";
    if (contentType && !contentType.includes("application/json")) return null;
    const data = await response.json().catch(() => null);
    if (!data || typeof data !== "object" || typeof data.canStar !== "boolean") return null;
    return {
      stars: typeof data.count === "number" ? data.count : null,
      starred: data.starred === true,
      canStar: data.canStar === true,
    };
  } catch (_error) {
    return null;
  }
}

async function postLocalStar(retry = true) {
  const authHeaders = await getLocalApiAuthHeaders();
  const response = await fetch("/api/github-star", {
    method: "POST",
    headers: {
      Accept: "application/json",
      ...authHeaders,
    },
    cache: "no-store",
  });
  if (response.status === 401 && retry) {
    clearLocalApiAuthToken();
    return postLocalStar(false);
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const reason =
      response.status === 401 || response.status === 403
        ? "unauthorized"
        : "request_failed";
    return { ok: false, starred: false, reason };
  }
  return data;
}

function broadcastStarUpdate(detail) {
  globalStarSyncSeq += 1;
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  window.dispatchEvent(new CustomEvent(STAR_SYNC_EVENT, { detail }));
}

export function useGithubStar(repo = DEFAULT_REPO, { checkScreenshotCapture = false } = {}) {
  const [stars, setStars] = useState(null);
  const [starred, setStarred] = useState(false);
  const [canStar, setCanStar] = useState(false);
  const [starring, setStarring] = useState(false);
  const [fallbackLinkNeeded, setFallbackLinkNeeded] = useState(false);
  const localMutationSeqRef = useRef(0);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const prefersReducedMotion = readPrefersReducedMotion();
    const screenshotCapture = checkScreenshotCapture ? readScreenshotCapture() : false;
    if (!shouldFetchGithubStars({ prefersReducedMotion, screenshotCapture })) return;

    let cancelled = false;
    const startedGlobalSeq = globalStarSyncSeq;
    const startedLocalSeq = localMutationSeqRef.current;

    function isStaleRead() {
      return (
        cancelled ||
        globalStarSyncSeq !== startedGlobalSeq ||
        localMutationSeqRef.current !== startedLocalSeq
      );
    }

    async function loadStarState() {
      if (repo === DEFAULT_REPO) {
        const localStatus = await fetchLocalStarStatus();
        if (isStaleRead()) {
          // A failed write may have disabled local mutations without knowing
          // the public count. Do not revive stale auth or replace a newer count.
          if (!cancelled && typeof localStatus?.stars === "number") {
            setStars((current) => current ?? localStatus.stars);
          }
          return;
        }
        if (localStatus) {
          setStars(localStatus.stars);
          setStarred(localStatus.starred);
          setCanStar(localStatus.canStar);
          return;
        }
      }

      try {
        const response = await fetch(`https://api.github.com/repos/${repo}`);
        const data = await response.json().catch(() => null);
        if (!isStaleRead() && data && typeof data.stargazers_count === "number") {
          setStars(data.stargazers_count);
        }
      } catch (_error) {
        // Ignore network errors gracefully.
      }
    }

    loadStarState();
    return () => {
      cancelled = true;
    };
  }, [repo, checkScreenshotCapture]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    function onStarUpdate(event) {
      const detail = event?.detail;
      if (!detail || detail.repo !== repo) return;
      localMutationSeqRef.current += 1;
      if (typeof detail.starred === "boolean") setStarred(detail.starred);
      if (typeof detail.stars === "number") setStars(detail.stars);
      if (typeof detail.canStar === "boolean") setCanStar(detail.canStar);
      if (typeof detail.fallbackLinkNeeded === "boolean") {
        setFallbackLinkNeeded(detail.fallbackLinkNeeded);
      }
    }
    window.addEventListener(STAR_SYNC_EVENT, onStarUpdate);
    return () => window.removeEventListener(STAR_SYNC_EVENT, onStarUpdate);
  }, [repo]);

  const handleStarClick = useCallback(
    async (event) => {
      // Once starred, or when local GitHub auth is unavailable, let the anchor navigate directly.
      if (starred || !canStar || repo !== DEFAULT_REPO) {
        if (fallbackLinkNeeded) {
          setFallbackLinkNeeded(false);
        }
        return;
      }

      event.preventDefault();
      if (starring || starInFlight) return;
      starInFlight = true;

      const repoUrl = `https://github.com/${repo}`;
      setStarring(true);
      try {
        const result = await postLocalStar();
        if (result?.ok && result?.starred) {
          const nextStars =
            typeof result.count === "number"
              ? result.count
              : typeof stars === "number"
                ? stars + 1
                : stars;
          localMutationSeqRef.current += 1;
          setStarred(true);
          setStars(nextStars);
          setFallbackLinkNeeded(false);
          broadcastStarUpdate({
            repo,
            starred: true,
            stars: nextStars,
            canStar: true,
            fallbackLinkNeeded: false,
          });
          return;
        }

        const opened = openExternalRepo(repoUrl);
        const disableLocalStar =
          result?.reason === "no_auth" ||
          result?.reason === "unauthorized" ||
          !opened;
        if (disableLocalStar) {
          localMutationSeqRef.current += 1;
          setCanStar(false);
        }
        if (!opened) {
          setFallbackLinkNeeded(true);
        }
        broadcastStarUpdate({
          repo,
          ...(typeof result?.count === "number" ? { stars: result.count } : {}),
          ...(disableLocalStar ? { canStar: false } : {}),
          ...(!opened ? { fallbackLinkNeeded: true } : {}),
        });
      } catch (_error) {
        const opened = openExternalRepo(repoUrl);
        localMutationSeqRef.current += 1;
        setCanStar(false);
        if (!opened) {
          setFallbackLinkNeeded(true);
        }
        broadcastStarUpdate({
          repo,
          canStar: false,
          ...(!opened ? { fallbackLinkNeeded: true } : {}),
        });
      } finally {
        starInFlight = false;
        setStarring(false);
      }
    },
    [starred, canStar, starring, fallbackLinkNeeded, repo, stars],
  );

  return {
    stars,
    starred,
    canStar,
    starring,
    fallbackLinkNeeded,
    handleStarClick,
  };
}
