"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  DEFAULT_GITHUB_REPO,
  githubRepoUrl,
  resolveGhBinary,
  resolveGithubToken,
  createGithubStarService,
} = require("../src/lib/github-star");
const { createLocalApiHandler } = require("../src/lib/local-api");

function mockResponse(status, body = null) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return body;
    },
  };
}

function createMockRes() {
  let statusCode = 200;
  let headers = {};
  let body = "";
  return {
    writeHead(code, nextHeaders = {}) {
      statusCode = code;
      headers = nextHeaders;
    },
    end(chunk = "") {
      body += chunk;
    },
    status() {
      return statusCode;
    },
    headers() {
      return headers;
    },
    json() {
      return JSON.parse(body);
    },
  };
}

test("resolveGithubToken prefers env tokens before invoking gh CLI", async () => {
  let ghCalled = false;
  const execFileImpl = (_cmd, _args, _opts, cb) => {
    ghCalled = true;
    cb(null, "gh-cli-token\n");
  };

  const fromEnv = await resolveGithubToken({
    env: { GH_TOKEN: "  env-token-123  " },
    execFileImpl,
  });
  assert.equal(fromEnv, "env-token-123");
  assert.equal(ghCalled, false);

  const fromGh = await resolveGithubToken({
    env: {},
    execFileImpl,
  });
  assert.equal(fromGh, "gh-cli-token");
  assert.equal(ghCalled, true);

  const missing = await resolveGithubToken({
    env: {},
    execFileImpl: (_cmd, _args, _opts, cb) => cb(new Error("ENOENT")),
  });
  assert.equal(missing, null);
});

test("resolveGhBinary locates gh in Homebrew dir under minimal macOS GUI PATH", async () => {
  let searchedDirs = [];
  const binary = resolveGhBinary({
    env: { PATH: "/usr/bin:/bin" },
    platform: "darwin",
    home: "/Users/tester",
    statBinaryInDirsImpl: (name, dirs) => {
      searchedDirs = dirs;
      assert.equal(name, "gh");
      return dirs.includes("/opt/homebrew/bin") ? "/opt/homebrew/bin/gh" : null;
    },
  });
  assert.equal(binary, "/opt/homebrew/bin/gh");
  assert.ok(searchedDirs.includes("/opt/homebrew/bin"));

  let invokedCmd = null;
  let invokedPath = null;
  const token = await resolveGithubToken({
    env: { PATH: "/usr/bin:/bin" },
    platform: "darwin",
    resolveGhBinaryImpl: () => "/opt/homebrew/bin/gh",
    execFileImpl: (cmd, _args, opts, cb) => {
      invokedCmd = cmd;
      invokedPath = opts?.env?.PATH || "";
      cb(null, "brew-gh-token\n");
    },
  });
  assert.equal(token, "brew-gh-token");
  assert.equal(invokedCmd, "/opt/homebrew/bin/gh");
  assert.ok(invokedPath.includes("/opt/homebrew/bin"));
});

test("createGithubStarService does not let a stale in-flight getStatus overwrite a completed star", async () => {
  let releaseInitialCount;
  const initialCountPending = new Promise((resolve) => {
    releaseInitialCount = resolve;
  });

  let getCountCalls = 0;
  const service = createGithubStarService({
    env: { GH_TOKEN: "test-token" },
    fetchImpl: async (url, init) => {
      if (init.method === "GET" && url.endsWith(`/user/starred/${DEFAULT_GITHUB_REPO}`)) {
        return mockResponse(404);
      }
      if (init.method === "GET" && url.endsWith(`/repos/${DEFAULT_GITHUB_REPO}`)) {
        getCountCalls += 1;
        if (getCountCalls === 1) {
          await initialCountPending;
          return mockResponse(200, { stargazers_count: 100 });
        }
        return mockResponse(200, { stargazers_count: 101 });
      }
      if (init.method === "PUT" && url.endsWith(`/user/starred/${DEFAULT_GITHUB_REPO}`)) {
        return mockResponse(204);
      }
      throw new Error(`Unexpected request: ${init.method} ${url}`);
    },
  });

  const slowReadPromise = service.getStatus();
  const starResult = await service.starRepo();
  assert.equal(starResult.ok, true);
  assert.equal(starResult.starred, true);
  assert.equal(starResult.count, 101);

  releaseInitialCount();
  const slowReadResult = await slowReadPromise;
  assert.equal(slowReadResult.starred, true);
  assert.equal(slowReadResult.count, 101);

  const cached = await service.getStatus();
  assert.equal(cached.starred, true);
  assert.equal(cached.count, 101);
});

test("createGithubStarService keeps abort timeout active while reading response JSON body", async () => {
  const service = createGithubStarService({
    env: { GH_TOKEN: "test-token" },
    timeoutMs: 30,
    fetchImpl: async (url, init) => {
      if (init.method === "PUT" && url.endsWith(`/user/starred/${DEFAULT_GITHUB_REPO}`)) {
        return mockResponse(204);
      }
      if (init.method === "GET" && url.endsWith(`/repos/${DEFAULT_GITHUB_REPO}`)) {
        // Resolve headers immediately, then stall body until aborted.
        return {
          status: 200,
          ok: true,
          json() {
            return new Promise((_resolve, reject) => {
              init.signal.addEventListener("abort", () => {
                reject(new Error("aborted"));
              });
            });
          },
        };
      }
      throw new Error(`Unexpected request: ${init.method} ${url}`);
    },
  });

  const result = await service.starRepo();
  assert.deepEqual(result, {
    ok: true,
    repo: DEFAULT_GITHUB_REPO,
    starred: true,
    count: null,
  });
});

test("createGithubStarService reports unstarred/starred status and caches reads", async () => {
  let fetchCalls = 0;
  let currentTime = 1_000;

  const service = createGithubStarService({
    env: { GH_TOKEN: "test-token" },
    now: () => currentTime,
    cacheTtlMs: 60_000,
    fetchImpl: async (url, init) => {
      fetchCalls += 1;
      assert.equal(init.headers.Authorization, "Bearer test-token");
      if (url.endsWith(`/user/starred/${DEFAULT_GITHUB_REPO}`)) {
        return mockResponse(404);
      }
      if (url.endsWith(`/repos/${DEFAULT_GITHUB_REPO}`)) {
        return mockResponse(200, { stargazers_count: 512 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const first = await service.getStatus();
  assert.deepEqual(first, {
    repo: DEFAULT_GITHUB_REPO,
    starred: false,
    count: 512,
    canStar: true,
  });
  assert.equal(fetchCalls, 2);

  // Cached within TTL
  currentTime += 10_000;
  const second = await service.getStatus();
  assert.deepEqual(second, first);
  assert.equal(fetchCalls, 2);
});

test("createGithubStarService falls back cleanly when no GitHub auth is available", async () => {
  const service = createGithubStarService({
    env: {},
    execFileImpl: (_cmd, _args, _opts, cb) => cb(new Error("not logged in")),
    fetchImpl: async (url, init) => {
      assert.equal(init.headers.Authorization, undefined);
      if (url.endsWith(`/repos/${DEFAULT_GITHUB_REPO}`)) {
        return mockResponse(200, { stargazers_count: 900 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const status = await service.getStatus();
  assert.deepEqual(status, {
    repo: DEFAULT_GITHUB_REPO,
    starred: false,
    count: 900,
    canStar: false,
  });

  const starResult = await service.starRepo();
  assert.deepEqual(starResult, {
    ok: false,
    repo: DEFAULT_GITHUB_REPO,
    starred: false,
    count: 900,
    reason: "no_auth",
    fallbackUrl: githubRepoUrl(),
  });
});

test("createGithubStarService stars the repository via PUT and updates cached state", async () => {
  let putSeen = false;
  const service = createGithubStarService({
    env: { GITHUB_TOKEN: "ghp_secret" },
    fetchImpl: async (url, init) => {
      if (init.method === "PUT" && url.endsWith(`/user/starred/${DEFAULT_GITHUB_REPO}`)) {
        putSeen = true;
        assert.equal(init.headers["Content-Length"], "0");
        assert.equal(init.headers.Authorization, "Bearer ghp_secret");
        return mockResponse(204);
      }
      if (init.method === "GET" && url.endsWith(`/repos/${DEFAULT_GITHUB_REPO}`)) {
        return mockResponse(200, { stargazers_count: 513 });
      }
      throw new Error(`Unexpected request: ${init.method} ${url}`);
    },
  });

  const result = await service.starRepo();
  assert.equal(putSeen, true);
  assert.deepEqual(result, {
    ok: true,
    repo: DEFAULT_GITHUB_REPO,
    starred: true,
    count: 513,
  });

  const cached = await service.getStatus();
  assert.equal(cached.starred, true);
  assert.equal(cached.count, 513);
  assert.equal(cached.canStar, true);
});

test("createGithubStarService marks unauthorized when GitHub rejects the token", async () => {
  const service = createGithubStarService({
    env: { GH_TOKEN: "expired-token" },
    fetchImpl: async () => mockResponse(401),
  });

  const result = await service.starRepo();
  assert.deepEqual(result, {
    ok: false,
    repo: DEFAULT_GITHUB_REPO,
    starred: false,
    count: null,
    reason: "unauthorized",
    fallbackUrl: githubRepoUrl(),
  });
});

test("local API /api/github-star enforces loopback origin and local auth token", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-github-star-api-"));
  try {
    let starCalled = 0;
    const fakeService = {
      async getStatus() {
        return { repo: DEFAULT_GITHUB_REPO, starred: false, count: 42, canStar: true };
      },
      async starRepo() {
        starCalled += 1;
        return { ok: true, repo: DEFAULT_GITHUB_REPO, starred: true, count: 43 };
      },
    };

    const handler = createLocalApiHandler({
      queuePath: path.join(tmpDir, "queue.jsonl"),
      trackerDataDir: tmpDir,
      localHosts: ["tracker.test"],
      githubStarService: fakeService,
    });

    // Reject cross-origin GET
    const evilGetRes = createMockRes();
    await handler(
      { method: "GET", headers: { origin: "https://evil.example" } },
      evilGetRes,
      new URL("http://127.0.0.1:7680/api/github-star"),
    );
    assert.equal(evilGetRes.status(), 403);

    // Allow loopback GET
    const getRes = createMockRes();
    await handler(
      { method: "GET", headers: { origin: "http://127.0.0.1:7680" } },
      getRes,
      new URL("http://127.0.0.1:7680/api/github-star"),
    );
    assert.equal(getRes.status(), 200);
    assert.deepEqual(getRes.json(), {
      repo: DEFAULT_GITHUB_REPO,
      starred: false,
      count: 42,
      canStar: true,
    });

    const alias = createMockRes();
    await handler(
      { method: "GET", headers: { host: "tracker.test:7680", referer: "http://tracker.test:7680/dashboard" } },
      alias,
      new URL("http://tracker.test:7680/api/github-star"),
    );
    assert.equal(alias.status(), 200);
    assert.equal(alias.json().count, 42);

    // Reject unauthenticated POST
    const unauthPostRes = createMockRes();
    await handler(
      { method: "POST", headers: { origin: "http://127.0.0.1:7680" } },
      unauthPostRes,
      new URL("http://127.0.0.1:7680/api/github-star"),
    );
    assert.equal(unauthPostRes.status(), 401);
    assert.equal(starCalled, 0);

    // Obtain local auth token via /api/local-auth
    const authRes = createMockRes();
    await handler(
      { method: "GET", headers: { origin: "http://127.0.0.1:7680" } },
      authRes,
      new URL("http://127.0.0.1:7680/api/local-auth"),
    );
    assert.equal(authRes.status(), 200);
    const { token } = authRes.json();

    // Authorized POST succeeds
    const postRes = createMockRes();
    await handler(
      {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1:7680",
          "x-tokentracker-local-auth": token,
        },
      },
      postRes,
      new URL("http://127.0.0.1:7680/api/github-star"),
    );
    assert.equal(postRes.status(), 200);
    assert.deepEqual(postRes.json(), {
      ok: true,
      repo: DEFAULT_GITHUB_REPO,
      starred: true,
      count: 43,
    });
    assert.equal(starCalled, 1);

    // Unsupported method returns 405
    const deleteRes = createMockRes();
    await handler(
      { method: "DELETE", headers: { origin: "http://127.0.0.1:7680" } },
      deleteRes,
      new URL("http://127.0.0.1:7680/api/github-star"),
    );
    assert.equal(deleteRes.status(), 405);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("two concurrent controls write once and do not inflate the fallback count", async () => {
  let writes = 0;
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const service = createGithubStarService({
    env: { GH_TOKEN: "test-fixture" },
    fetchImpl: async (url, init) => {
      if (init.method === "PUT") {
        writes++;
        await hold;
        return mockResponse(204);
      }
      if (url.includes("/user/starred/")) return mockResponse(404);
      return writes ? mockResponse(503) : mockResponse(200, { stargazers_count: 20 });
    },
  });
  assert.equal((await service.getStatus()).count, 20);
  const a = service.starRepo();
  const b = service.starRepo();
  await new Promise(resolve => setImmediate(resolve));
  release();
  const results = await Promise.all([a, b]);
  assert.equal(writes, 1);
  assert.deepEqual(results.map(r => r.count), [21, 21]);
  assert.equal((await service.getStatus()).starred, true);
});

test("a status refresh during a pending star cannot increment its fallback count twice", async () => {
  let releaseWrite;
  const pending = new Promise(resolve => { releaseWrite = resolve; });
  let receivedWrite;
  const started = new Promise(resolve => { receivedWrite = resolve; });
  let starred = false;
  let failCount = false;
  const service = createGithubStarService({
    env: { GH_TOKEN: "test-only" },
    fetchImpl: async (url, init) => {
      if (init.method === "PUT") {
        starred = true;
        receivedWrite();
        await pending;
        return mockResponse(204);
      }
      if (url.endsWith("/user/starred/" + DEFAULT_GITHUB_REPO)) return mockResponse(starred ? 204 : 404);
      return failCount ? mockResponse(503) : mockResponse(200, { stargazers_count: starred ? 21 : 20 });
    },
  });
  assert.equal((await service.getStatus()).count, 20);
  const write = service.starRepo();
  await started;
  try {
    assert.equal((await service.getStatus({ forceRefresh: true })).count, 21);
    failCount = true;
  } finally {
    releaseWrite();
  }
  assert.equal((await write).count, 21);
  assert.equal((await service.getStatus()).count, 21);
});
