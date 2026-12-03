import { useCallback, useEffect, useState } from "react";
import { clearLocalApiAuthToken, getLocalApiAuthHeaders } from "../lib/local-api-auth";
import { shouldFetchGithubStars } from "../ui/dashboard/util/should-fetch-github-stars.js";

const DEFAULT_REPO = "xiufengsun/TokenTracker";
const STAR_SYNC_EVENT = "tokentracker:github-star-updated";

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
    return { ok: false, starred: false };
  }
  return data;
}

function broadcastStarUpdate(detail) {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  window.dispatchEvent(new CustomEvent(STAR_SYNC_EVENT, { detail }));
}

export function useGithubStar(repo = DEFAULT_REPO, { checkScreenshotCapture = false } = {}) {
  const [stars, setStars] = useState(null);
  const [starred, setStarred] = useState(false);
  const [canStar, setCanStar] = useState(false);
  const [starring, setStarring] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const prefersReducedMotion = readPrefersReducedMotion();
    const screenshotCapture = checkScreenshotCapture ? readScreenshotCapture() : false;
    if (!shouldFetchGithubStars({ prefersReducedMotion, screenshotCapture })) return;

    let cancelled = false;

    async function loadStarState() {
      if (repo === DEFAULT_REPO) {
        const localStatus = await fetchLocalStarStatus();
        if (cancelled) return;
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
        if (!cancelled && data && typeof data.stargazers_count === "number") {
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
      if (typeof detail.starred === "boolean") setStarred(detail.starred);
      if (typeof detail.stars === "number") setStars(detail.stars);
      if (typeof detail.canStar === "boolean") setCanStar(detail.canStar);
    }
    window.addEventListener(STAR_SYNC_EVENT, onStarUpdate);
    return () => window.removeEventListener(STAR_SYNC_EVENT, onStarUpdate);
  }, [repo]);

  const handleStarClick = useCallback(
    async (event) => {
      // Once starred, or when local GitHub auth is unavailable, let the link open the repository.
      if (starred || !canStar || repo !== DEFAULT_REPO) return;

      event.preventDefault();
      if (starring) return;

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
          setStarred(true);
          setStars(nextStars);
          broadcastStarUpdate({ repo, starred: true, stars: nextStars, canStar: true });
          return;
        }

        if (result?.reason === "no_auth" || result?.reason === "unauthorized") {
          setCanStar(false);
          broadcastStarUpdate({ repo, starred: false, canStar: false });
        }
        window.open(result?.fallbackUrl || repoUrl, "_blank", "noopener,noreferrer");
      } catch (_error) {
        window.open(repoUrl, "_blank", "noopener,noreferrer");
      } finally {
        setStarring(false);
      }
    },
    [starred, canStar, starring, repo, stars],
  );

  return {
    stars,
    starred,
    canStar,
    starring,
    handleStarClick,
  };
}
