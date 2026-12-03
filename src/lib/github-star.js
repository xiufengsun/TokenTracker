"use strict";

const { execFile } = require("node:child_process");

const DEFAULT_GITHUB_REPO = "xiufengsun/TokenTracker";
const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_WEB_BASE = "https://github.com";
const GH_AUTH_TIMEOUT_MS = 3000;
const GITHUB_FETCH_TIMEOUT_MS = 8000;
const STATUS_CACHE_TTL_MS = 5 * 60 * 1000;

function githubRepoUrl(repo = DEFAULT_GITHUB_REPO) {
  return `${GITHUB_WEB_BASE}/${repo}`;
}

function buildGithubHeaders(token) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "TokenTracker",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function runGhAuthToken(execFileImpl = execFile) {
  return new Promise((resolve) => {
    try {
      execFileImpl(
        "gh",
        ["auth", "token"],
        { timeout: GH_AUTH_TIMEOUT_MS, windowsHide: true },
        (error, stdout) => {
          if (error || typeof stdout !== "string") {
            resolve(null);
            return;
          }
          const token = stdout.trim();
          resolve(token || null);
        },
      );
    } catch (_error) {
      resolve(null);
    }
  });
}

async function resolveGithubToken({ env = process.env, execFileImpl = execFile } = {}) {
  const envToken = String(env?.GH_TOKEN || env?.GITHUB_TOKEN || "").trim();
  if (envToken) return envToken;
  return runGhAuthToken(execFileImpl);
}

async function fetchWithTimeout(fetchImpl, url, options = {}) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), GITHUB_FETCH_TIMEOUT_MS) : null;
  try {
    return await fetchImpl(url, {
      ...options,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchRepoStarCount({ repo = DEFAULT_GITHUB_REPO, token = null, fetchImpl = fetch } = {}) {
  try {
    const response = await fetchWithTimeout(fetchImpl, `${GITHUB_API_BASE}/repos/${repo}`, {
      method: "GET",
      headers: buildGithubHeaders(token),
    });
    if (!response?.ok) return null;
    const data = await response.json().catch(() => null);
    return typeof data?.stargazers_count === "number" ? data.stargazers_count : null;
  } catch (_error) {
    return null;
  }
}

async function fetchStarredState({ repo = DEFAULT_GITHUB_REPO, token, fetchImpl = fetch } = {}) {
  if (!token) {
    return { starred: false, canStar: false };
  }
  try {
    const response = await fetchWithTimeout(fetchImpl, `${GITHUB_API_BASE}/user/starred/${repo}`, {
      method: "GET",
      headers: buildGithubHeaders(token),
    });
    if (response?.status === 204) {
      return { starred: true, canStar: true };
    }
    if (response?.status === 404) {
      return { starred: false, canStar: true };
    }
    // 401/403 means the local token is expired or lacks repo scope; fall back to browser.
    return { starred: false, canStar: false };
  } catch (_error) {
    return { starred: false, canStar: false };
  }
}

function createGithubStarService({
  repo = DEFAULT_GITHUB_REPO,
  env = process.env,
  execFileImpl = execFile,
  fetchImpl = fetch,
  now = () => Date.now(),
  cacheTtlMs = STATUS_CACHE_TTL_MS,
} = {}) {
  let cachedStatus = null;
  let cachedAt = 0;

  async function getStatus({ forceRefresh = false } = {}) {
    const currentTime = now();
    if (!forceRefresh && cachedStatus && currentTime - cachedAt < cacheTtlMs) {
      return { ...cachedStatus };
    }

    const token = await resolveGithubToken({ env, execFileImpl });
    const [starredState, count] = await Promise.all([
      fetchStarredState({ repo, token, fetchImpl }),
      fetchRepoStarCount({ repo, token, fetchImpl }),
    ]);

    const status = {
      repo,
      starred: starredState.starred,
      count,
      canStar: starredState.canStar,
    };
    cachedStatus = status;
    cachedAt = now();
    return { ...status };
  }

  async function starRepo() {
    const fallbackUrl = githubRepoUrl(repo);
    const token = await resolveGithubToken({ env, execFileImpl });
    if (!token) {
      return { ok: false, repo, starred: false, count: cachedStatus?.count ?? null, reason: "no_auth", fallbackUrl };
    }

    const wasStarred = cachedStatus?.starred === true;
    try {
      const response = await fetchWithTimeout(fetchImpl, `${GITHUB_API_BASE}/user/starred/${repo}`, {
        method: "PUT",
        headers: {
          ...buildGithubHeaders(token),
          "Content-Length": "0",
        },
      });

      if (response?.status === 204 || response?.ok) {
        const prevCount = typeof cachedStatus?.count === "number" ? cachedStatus.count : null;
        const freshCount = await fetchRepoStarCount({ repo, token, fetchImpl });
        const nextCount =
          typeof freshCount === "number"
            ? freshCount
            : prevCount !== null
              ? prevCount + (wasStarred ? 0 : 1)
              : null;

        cachedStatus = {
          repo,
          starred: true,
          count: nextCount,
          canStar: true,
        };
        cachedAt = now();
        return { ok: true, repo, starred: true, count: nextCount };
      }

      if (response?.status === 401 || response?.status === 403) {
        cachedStatus = {
          repo,
          starred: false,
          count: cachedStatus?.count ?? null,
          canStar: false,
        };
        cachedAt = now();
        return { ok: false, repo, starred: false, count: cachedStatus.count, reason: "unauthorized", fallbackUrl };
      }

      return { ok: false, repo, starred: false, count: cachedStatus?.count ?? null, reason: "request_failed", fallbackUrl };
    } catch (_error) {
      return { ok: false, repo, starred: false, count: cachedStatus?.count ?? null, reason: "request_failed", fallbackUrl };
    }
  }

  function clearCache() {
    cachedStatus = null;
    cachedAt = 0;
  }

  return {
    getStatus,
    starRepo,
    clearCache,
  };
}

module.exports = {
  DEFAULT_GITHUB_REPO,
  githubRepoUrl,
  resolveGithubToken,
  createGithubStarService,
};
