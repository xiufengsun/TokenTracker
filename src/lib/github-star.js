"use strict";

const { execFile } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

const {
  commonGlobalBinDirectories,
  resolvedCliEnvironment,
  statBinaryInDirs,
} = require("./command-runner");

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

function ghSearchDirectories({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const pathValue = env?.PATH || env?.Path || "";
  const pathDirs = String(pathValue)
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);

  const globalDirs = commonGlobalBinDirectories({ home, platform });
  const platformExtras =
    platform === "win32"
      ? [
          path.join(env?.ProgramFiles || "C:\\Program Files", "GitHub CLI"),
          env?.["ProgramFiles(x86)"] ? path.join(env["ProgramFiles(x86)"], "GitHub CLI") : null,
          env?.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs", "GitHub CLI") : null,
        ].filter(Boolean)
      : [];

  return [...new Set([...pathDirs, ...globalDirs, ...platformExtras])];
}

function resolveGhBinary({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  statBinaryInDirsImpl = statBinaryInDirs,
} = {}) {
  const dirs = ghSearchDirectories({ env, platform, home });
  return statBinaryInDirsImpl("gh", dirs, platform);
}

function runGhAuthToken({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  execFileImpl = execFile,
  resolveGhBinaryImpl = null,
} = {}) {
  // Resolve an absolute path so Finder-launched macOS apps (minimal PATH) still
  // locate Homebrew/local `gh` and Windows avoids cwd hijacking.
  const binaryPath = resolveGhBinaryImpl
    ? resolveGhBinaryImpl({ env, platform, home })
    : execFileImpl === execFile
      ? resolveGhBinary({ env, platform, home })
      : "gh";

  if (!binaryPath) {
    return Promise.resolve(null);
  }

  const childEnv =
    binaryPath !== "gh"
      ? resolvedCliEnvironment(binaryPath, { env, platform })
      : env;

  return new Promise((resolve) => {
    try {
      execFileImpl(
        binaryPath,
        ["auth", "token"],
        { timeout: GH_AUTH_TIMEOUT_MS, windowsHide: true, env: childEnv },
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

async function resolveGithubToken({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  execFileImpl = execFile,
  resolveGhBinaryImpl = null,
} = {}) {
  const envToken = String(env?.GH_TOKEN || env?.GITHUB_TOKEN || "").trim();
  if (envToken) return envToken;
  return runGhAuthToken({ env, platform, home, execFileImpl, resolveGhBinaryImpl });
}

async function fetchWithTimeout(
  fetchImpl,
  url,
  options = {},
  consume = null,
  timeoutMs = GITHUB_FETCH_TIMEOUT_MS,
) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(url, {
      ...options,
      ...(controller ? { signal: controller.signal } : {}),
    });
    // Keep the abort timer active while reading the response body so a stalled
    // stream after headers arrive still obeys the deadline.
    if (typeof consume === "function") {
      return await consume(response);
    }
    return response;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchRepoStarCount({
  repo = DEFAULT_GITHUB_REPO,
  token = null,
  fetchImpl = fetch,
  timeoutMs = GITHUB_FETCH_TIMEOUT_MS,
} = {}) {
  try {
    return await fetchWithTimeout(
      fetchImpl,
      `${GITHUB_API_BASE}/repos/${repo}`,
      {
        method: "GET",
        headers: buildGithubHeaders(token),
      },
      async (response) => {
        if (!response?.ok) return null;
        const data = await response.json();
        return typeof data?.stargazers_count === "number" ? data.stargazers_count : null;
      },
      timeoutMs,
    );
  } catch (_error) {
    return null;
  }
}

async function fetchStarredState({
  repo = DEFAULT_GITHUB_REPO,
  token,
  fetchImpl = fetch,
  timeoutMs = GITHUB_FETCH_TIMEOUT_MS,
} = {}) {
  if (!token) {
    return { starred: false, canStar: false };
  }
  try {
    const response = await fetchWithTimeout(
      fetchImpl,
      `${GITHUB_API_BASE}/user/starred/${repo}`,
      {
        method: "GET",
        headers: buildGithubHeaders(token),
      },
      null,
      timeoutMs,
    );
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
  platform = process.platform,
  home = os.homedir(),
  execFileImpl = execFile,
  resolveGhBinaryImpl = null,
  fetchImpl = fetch,
  now = () => Date.now(),
  cacheTtlMs = STATUS_CACHE_TTL_MS,
  timeoutMs = GITHUB_FETCH_TIMEOUT_MS,
} = {}) {
  let cachedStatus = null;
  let cachedAt = 0;
  let cacheGeneration = 0;

  async function getStatus({ forceRefresh = false } = {}) {
    const currentTime = now();
    if (!forceRefresh && cachedStatus && currentTime - cachedAt < cacheTtlMs) {
      return { ...cachedStatus };
    }

    const generation = cacheGeneration;
    const token = await resolveGithubToken({ env, platform, home, execFileImpl, resolveGhBinaryImpl });
    const [starredState, count] = await Promise.all([
      fetchStarredState({ repo, token, fetchImpl, timeoutMs }),
      fetchRepoStarCount({ repo, token, fetchImpl, timeoutMs }),
    ]);

    const status = {
      repo,
      starred: starredState.starred,
      count,
      canStar: starredState.canStar,
    };
    // Avoid letting an older in-flight read overwrite a newer star mutation.
    if (generation === cacheGeneration) {
      cachedStatus = status;
      cachedAt = now();
      return { ...status };
    }
    return cachedStatus ? { ...cachedStatus } : { ...status };
  }

  // A single dashboard can render both a header and a sidebar. Coalesce
  // concurrent writes to this repository, including across browser tabs.
  let pendingWrite = null;
  function starRepo() {
    if (!pendingWrite) {
      pendingWrite = applyStar().finally(() => { pendingWrite = null; });
    }
    return pendingWrite;
  }

  async function applyStar() {
    const fallbackUrl = githubRepoUrl(repo);
    const token = await resolveGithubToken({ env, platform, home, execFileImpl, resolveGhBinaryImpl });
    if (!token) {
      return { ok: false, repo, starred: false, count: cachedStatus?.count ?? null, reason: "no_auth", fallbackUrl };
    }

    // A concurrent refresh can already reflect this write while its PUT is pending.
    const wasStarred = cachedStatus?.starred === true;
    const prevCount = typeof cachedStatus?.count === "number" ? cachedStatus.count : null;
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        `${GITHUB_API_BASE}/user/starred/${repo}`,
        {
          method: "PUT",
          headers: {
            ...buildGithubHeaders(token),
            "Content-Length": "0",
          },
        },
        null,
        timeoutMs,
      );

      if (response?.status === 204 || response?.ok) {
        const freshCount = await fetchRepoStarCount({ repo, token, fetchImpl, timeoutMs });
        const nextCount =
          typeof freshCount === "number"
            ? freshCount
            : prevCount !== null
              ? prevCount + (wasStarred ? 0 : 1)
              : null;

        cacheGeneration += 1;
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
        cacheGeneration += 1;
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
    cacheGeneration += 1;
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
  resolveGhBinary,
  resolveGithubToken,
  createGithubStarService,
};
