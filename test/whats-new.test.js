const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  RELEASES_PAGE_URL,
  normalizeVersion,
  compareVersions,
  isNewerVersion,
  markSeenVersion,
  extractCompareRange,
  parseCompareCommits,
  parseReleaseBody,
  normalizeGitHubRelease,
  selectReleasesSince,
  selectReleasesUpTo,
  createWhatsNewService,
} = require("../src/lib/whats-new");
const { createLocalApiHandler } = require("../src/lib/local-api");

test("version helpers normalize, compare, and advance monotonically", () => {
  assert.equal(normalizeVersion("v1.5.56+abc123"), "1.5.56");
  assert.equal(normalizeVersion(" 1.5.56-rc.1 "), "1.5.56");
  assert.equal(normalizeVersion("invalid"), "");
  assert.equal(compareVersions("1.5.52", "1.5.56"), -1);
  assert.equal(compareVersions("1.5.56", "1.5.56"), 0);
  assert.equal(compareVersions("1.10.0", "1.9.9"), 1);

  assert.equal(isNewerVersion("1.5.56", undefined), true);
  assert.equal(isNewerVersion("1.5.56", "1.5.55"), true);
  assert.equal(isNewerVersion("1.5.56", "1.5.56"), false);
  assert.equal(isNewerVersion("1.5.55", "1.5.56"), false);

  assert.equal(markSeenVersion(undefined, "1.5.56"), "1.5.56");
  assert.equal(markSeenVersion("1.5.52", "1.5.56"), "1.5.56");
  // Downgrading must not lower the stored watermark.
  assert.equal(markSeenVersion("1.5.56", "1.5.52"), "1.5.56");
});

test("parseReleaseBody strips checksum blocks, full changelog footers, and parses fallback bullets", () => {
  const summaryBody = [
    "Fix the Liquid Glass dark-mode styles that the 1.5.55 build left layered.",
    "",
    "<!-- sha256sums -->",
    "",
    "### SHA-256 checksums",
    "```",
    "7de68a05d399c099  TokenTracker-Setup.exe",
    "```",
  ].join("\n");
  const parsedSummary = parseReleaseBody(summaryBody);
  assert.equal(parsedSummary.hasNotes, true);
  assert.equal(
    parsedSummary.summary,
    "Fix the Liquid Glass dark-mode styles that the 1.5.55 build left layered.",
  );
  assert.deepEqual(parsedSummary.items, []);

  const inlineChangelogBody =
    "Track credits from compatible gateways. [Full changelog](https://github.com/xiufengsun/TokenTracker/compare/v1.5.34...v1.5.35)";
  assert.equal(
    parseReleaseBody(inlineChangelogBody).summary,
    "Track credits from compatible gateways.",
  );

  const emptyMaintenanceBody = [
    "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.50...v1.5.51",
    "<!-- sha256sums -->",
    "### SHA-256 checksums",
    "abc  TokenTracker-Setup.exe",
  ].join("\n");
  const parsedEmpty = parseReleaseBody(emptyMaintenanceBody);
  assert.equal(parsedEmpty.hasNotes, false);
  assert.equal(parsedEmpty.summary, "");
  assert.deepEqual(parsedEmpty.items, []);
  assert.deepEqual(parsedEmpty.compareRange, {
    base: "v1.5.50",
    head: "v1.5.51",
    key: "v1.5.50...v1.5.51",
  });

  const bulletsOnlyBody = [
    "## What's Changed",
    "* chore: bump the production-dependencies group with 2 updates by @dependabot[bot] in https://github.com/xiufengsun/TokenTracker/pull/1219",
    "* feat(dashboard): add post-update release notes dialog by @alice in https://github.com/xiufengsun/TokenTracker/pull/1301",
    "* fix(cursor): preserve usage export diagnostics by @xiufengsun in https://github.com/xiufengsun/TokenTracker/pull/1222",
    "* fix(antigravity): show pacing for official CLI quota windows by @xiufengsun in https://github.com/xiufengsun/TokenTracker/pull/1223",
    "* fix(limits): retain valid custom credit readings during outages by @xiufengsun in https://github.com/xiufengsun/TokenTracker/pull/1224",
    "* refactor(sync): simplify queue replay cursor by @xiufengsun in https://github.com/xiufengsun/TokenTracker/pull/1225",
    "* test(qoder): order cached observations explicitly by @xiufengsun in https://github.com/xiufengsun/TokenTracker/pull/1230",
    "",
    "## New Contributors",
    "* @alice made their first contribution in https://github.com/xiufengsun/TokenTracker/pull/1301",
  ].join("\n");
  const parsedBullets = parseReleaseBody(bulletsOnlyBody);
  assert.equal(parsedBullets.hasNotes, true);
  assert.equal(parsedBullets.summary, "");
  assert.equal(parsedBullets.items.length, 4);
  assert.equal(parsedBullets.moreItemsCount, 1);
  assert.deepEqual(parsedBullets.items[0], {
    type: "new",
    text: "dashboard: add post-update release notes dialog",
    prNumber: "1301",
  });
  assert.deepEqual(parsedBullets.items[1], {
    type: "fix",
    text: "cursor: preserve usage export diagnostics",
    prNumber: "1222",
  });
});

test("selectReleasesSince and selectReleasesUpTo filter versions and skip draft/prerelease/empty entries", () => {
  const rawReleases = [
    { tag_name: "v1.5.57-beta.1", prerelease: true, body: "Beta build" },
    { tag_name: "v1.5.57", draft: true, body: "Draft build" },
    { tag_name: "v1.5.56", body: "Fix dark-mode glass styles." },
    { tag_name: "v1.5.55", body: "Fix glass dropdown wrapping." },
    { tag_name: "v1.5.54", body: "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.53...v1.5.54" },
    { tag_name: "v1.5.53", body: "Add time filters and usage analysis." },
    { tag_name: "v1.5.52", body: "Refine Liquid Glass controls." },
  ];
  const normalized = rawReleases.map(normalizeGitHubRelease).filter(Boolean);

  const range = selectReleasesSince(normalized, "1.5.52", "1.5.56");
  assert.deepEqual(
    range.map((r) => r.version),
    ["1.5.56", "1.5.55", "1.5.53"],
  );

  // Without a prior watermark, only the current version is selected.
  const firstUpgrade = selectReleasesSince(normalized, null, "1.5.56");
  assert.deepEqual(
    firstUpgrade.map((r) => r.version),
    ["1.5.56"],
  );

  const upTo = selectReleasesUpTo(normalized, "1.5.55");
  assert.deepEqual(
    upTo.map((r) => r.version),
    ["1.5.55", "1.5.53", "1.5.52"],
  );
});

test("createWhatsNewService caches releases, refreshes when currentVersion is missing, and falls back to stale cache", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-whats-new-cache-"));
  const cachePath = path.join(tmpDir, "releases-cache.json");
  let clock = 1_000_000;
  let calls = 0;
  let mode = "v1";

  const service = createWhatsNewService({
    cachePath,
    cacheTtlMs: 30 * 60 * 1000,
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      if (mode === "fail") {
        return { ok: false, status: 403, json: async () => ({}) };
      }
      const list =
        mode === "v1"
          ? [{ tag_name: "v1.5.55", body: "First cached release." }]
          : [
              { tag_name: "v1.5.56", body: "New release appeared." },
              { tag_name: "v1.5.55", body: "First cached release." },
            ];
      return { ok: true, status: 200, json: async () => list };
    },
  });

  try {
    const first = await service.getReleases({ currentVersion: "1.5.55" });
    assert.equal(calls, 1);
    assert.equal(first.fetchError, false);
    assert.equal(first.releases[0].version, "1.5.55");
    assert.equal(fs.existsSync(cachePath), true);

    // Within TTL and version already cached -> no extra fetch.
    clock += 10_000;
    const second = await service.getReleases({ currentVersion: "1.5.55" });
    assert.equal(calls, 1);
    assert.equal(second.releases.length, 1);

    // Upgraded to a version absent from cache after cooldown -> refreshes.
    clock += 70_000;
    mode = "v2";
    const third = await service.getReleases({ currentVersion: "1.5.56" });
    assert.equal(calls, 2);
    assert.equal(third.releases[0].version, "1.5.56");

    // Expired cache + GitHub 403 -> falls back to stale cache without hard error.
    clock += 31 * 60 * 1000;
    mode = "fail";
    const fourth = await service.getReleases({ currentVersion: "1.5.56" });
    assert.equal(calls, 3);
    assert.equal(fourth.fetchError, false);
    assert.equal(fourth.stale, true);
    assert.equal(fourth.releases[0].version, "1.5.56");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function startTestServer(options) {
  const handler = createLocalApiHandler(options);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const handled = await handler(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("local API serves post-update releases, skips fresh installs, and persists acked version", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-whats-new-api-"));
  const queuePath = path.join(tmpDir, "queue.jsonl");
  const configPath = path.join(tmpDir, "config.json");

  let fetchCalls = 0;
  const mockWhatsNewService = createWhatsNewService({
    cachePath: path.join(tmpDir, "releases-cache.json"),
    fetchImpl: async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => [
          { tag_name: "v1.5.56", published_at: "2026-12-14T14:58:27Z", body: "Fix dark glass inputs." },
          { tag_name: "v1.5.55", published_at: "2026-12-14T14:15:30Z", body: "Fix glass dropdown wrapping." },
          { tag_name: "v1.5.52", published_at: "2026-12-14T04:29:43Z", body: "Refine Liquid Glass controls." },
        ],
      };
    },
  });

  const srv = await startTestServer({
    queuePath,
    trackerDataDir: tmpDir,
    serverVersion: "1.5.56",
    whatsNewService: mockWhatsNewService,
  });

  try {
    // 1. Fresh install: no queue.jsonl and no config.json -> no prompt and 0 GitHub fetches.
    const freshRes = await fetch(`${srv.baseUrl}/functions/tokentracker-whats-new?mode=since`);
    assert.equal(freshRes.status, 200);
    const freshBody = await freshRes.json();
    assert.equal(freshBody.isFreshInstall, true);
    assert.equal(freshBody.shouldPrompt, false);
    assert.equal(fetchCalls, 0);

    // 2. Existing user upgraded from 1.5.52 -> 1.5.56: prompts with (1.5.52, 1.5.56].
    fs.writeFileSync(configPath, JSON.stringify({ whatsNewSeenVersion: "1.5.52" }, null, 2));
    const upgradeRes = await fetch(`${srv.baseUrl}/functions/tokentracker-whats-new?mode=since`);
    assert.equal(upgradeRes.status, 200);
    const upgradeBody = await upgradeRes.json();
    assert.equal(upgradeBody.shouldPrompt, true);
    assert.equal(upgradeBody.seenVersion, "1.5.52");
    assert.equal(upgradeBody.currentVersion, "1.5.56");
    assert.equal(upgradeBody.releasesUrl, RELEASES_PAGE_URL);
    assert.deepEqual(
      upgradeBody.entries.map((e) => e.version),
      ["1.5.56", "1.5.55"],
    );
    assert.equal(fetchCalls, 1);

    // 3. Unauthenticated ack is rejected with 401.
    const unauthAck = await fetch(`${srv.baseUrl}/functions/tokentracker-whats-new/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: "1.5.56" }),
    });
    assert.equal(unauthAck.status, 401);

    // 4. Authenticated ack persists whatsNewSeenVersion to config.json.
    const authRes = await fetch(`${srv.baseUrl}/api/local-auth`);
    const { token } = await authRes.json();
    const ackRes = await fetch(`${srv.baseUrl}/functions/tokentracker-whats-new/ack`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.baseUrl,
        "x-tokentracker-local-auth": token,
      },
      body: JSON.stringify({ version: "1.5.56" }),
    });
    assert.equal(ackRes.status, 200);
    const ackBody = await ackRes.json();
    assert.equal(ackBody.ok, true);
    assert.equal(ackBody.seenVersion, "1.5.56");

    const savedConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(savedConfig.whatsNewSeenVersion, "1.5.56");

    // 5. Subsequent boot on the same version skips prompting and makes no GitHub fetch.
    const afterAckRes = await fetch(`${srv.baseUrl}/functions/tokentracker-whats-new?mode=since`);
    const afterAckBody = await afterAckRes.json();
    assert.equal(afterAckBody.shouldPrompt, false);
    assert.equal(afterAckBody.seenVersion, "1.5.56");
    assert.equal(fetchCalls, 1);

    // 6. Manual "all" mode still returns releases up to current version.
    const allRes = await fetch(`${srv.baseUrl}/functions/tokentracker-whats-new?mode=all`);
    const allBody = await allRes.json();
    assert.deepEqual(
      allBody.entries.map((e) => e.version),
      ["1.5.56", "1.5.55", "1.5.52"],
    );
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("extractCompareRange and parseCompareCommits distill user-facing changes from compare-only releases", () => {
  assert.deepEqual(
    extractCompareRange(
      "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.50...v1.5.51",
    ),
    { base: "v1.5.50", head: "v1.5.51", key: "v1.5.50...v1.5.51" },
  );
  assert.equal(extractCompareRange("https://example.com/compare/v1...v2"), null);

  const parsed = parseCompareCommits([
    { commit: { message: "perf(dashboard): keep leaderboard layouts stable\n\ndetails" } },
    { commit: { message: "feat(sync): add background sync retry (#1280)" } },
    { commit: { message: "fix(dashboard): preserve profile periods" } },
    { commit: { message: "test(sync): stabilize timing" } },
    { commit: { message: "Merge pull request #1280 from user/branch" } },
    { commit: { message: "chore(release): v1.5.51" } },
  ]);

  assert.equal(parsed.hasNotes, true);
  assert.equal(parsed.moreItemsCount, 0);
  assert.deepEqual(parsed.items, [
    { type: "fix", text: "dashboard: preserve profile periods" },
    { type: "new", text: "sync: add background sync retry", prNumber: "1280" },
    { type: "improve", text: "dashboard: keep leaderboard layouts stable" },
  ]);
});

test("enrichEmptyReleases caches compare lookups permanently, skips bundled versions, and halts on 403 rate limits", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-whats-new-compare-"));
  const cachePath = path.join(tmpDir, "releases-cache.json");
  const requestedUrls = [];
  let rateLimitCompare = false;

  const service = createWhatsNewService({
    cachePath,
    fetchImpl: async (url) => {
      requestedUrls.push(String(url));
      if (String(url).includes("/compare/")) {
        if (rateLimitCompare) {
          return { ok: false, status: 403, json: async () => ({ message: "API rate limit exceeded" }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            commits: [
              { commit: { message: "fix(dashboard): speed up shared links" } },
              { commit: { message: "chore(release): v1.5.48" } },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    },
  });

  try {
    const emptyEntries = [
      normalizeGitHubRelease({
        tag_name: "v1.5.51",
        body: "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.50...v1.5.51",
      }),
      normalizeGitHubRelease({
        tag_name: "v1.5.48",
        body: "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.47...v1.5.48",
      }),
    ];

    // 1.5.51 is skipped because it is already bundled; only 1.5.48 triggers a compare lookup.
    const first = await service.enrichEmptyReleases(emptyEntries, {
      skipVersions: new Set(["1.5.51"]),
    });
    assert.equal(requestedUrls.length, 1);
    assert.match(requestedUrls[0], /\/compare\/v1\.5\.47\.\.\.v1\.5\.48$/);
    assert.equal(first[0].hasNotes, false);
    assert.equal(first[1].hasNotes, true);
    assert.equal(first[1].items[0].text, "dashboard: speed up shared links");

    // Second pass hits permanent disk/memory compareCache with zero extra HTTP calls.
    const second = await service.enrichEmptyReleases(emptyEntries, {
      skipVersions: new Set(["1.5.51"]),
    });
    assert.equal(requestedUrls.length, 1);
    assert.equal(second[1].hasNotes, true);

    // Rate-limit 403 stops further compare lookups immediately without throwing.
    rateLimitCompare = true;
    const moreEmpty = [
      normalizeGitHubRelease({
        tag_name: "v1.5.47",
        body: "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.46...v1.5.47",
      }),
      normalizeGitHubRelease({
        tag_name: "v1.5.42",
        body: "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.41...v1.5.42",
      }),
    ];
    const third = await service.enrichEmptyReleases(moreEmpty);
    assert.equal(requestedUrls.length, 2); // halted after the first 403
    assert.equal(third[0].hasNotes, false);
    assert.equal(third[1].hasNotes, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("local API skips remote GitHub fetches when bundled versions cover the upgrade range and enriches unbundled compare-only releases", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-whats-new-bundled-api-"));
  const queuePath = path.join(tmpDir, "queue.jsonl");
  const configPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ whatsNewSeenVersion: "1.5.54" }, null, 2));

  let releaseFetches = 0;
  let compareFetches = 0;
  const service = createWhatsNewService({
    cachePath: path.join(tmpDir, "releases-cache.json"),
    fetchImpl: async (url) => {
      if (String(url).includes("/compare/")) {
        compareFetches += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            commits: [{ commit: { message: "fix(limits): keep cached quota after sleep" } }],
          }),
        };
      }
      releaseFetches += 1;
      return {
        ok: true,
        status: 200,
        json: async () => [
          { tag_name: "v1.5.56", body: "Fix dark glass." },
          {
            tag_name: "v1.5.48",
            body: "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.47...v1.5.48",
          },
        ],
      };
    },
  });

  const srv = await startTestServer({
    queuePath,
    trackerDataDir: tmpDir,
    serverVersion: "1.5.56",
    whatsNewService: service,
  });

  try {
    // 1. Upgrade 1.5.54 -> 1.5.56 fully covered by bundled versions -> 0 GitHub requests!
    const coveredRes = await fetch(
      `${srv.baseUrl}/functions/tokentracker-whats-new?mode=since&bundled=1.5.56,1.5.55,1.5.54,1.5.53`,
    );
    const coveredBody = await coveredRes.json();
    assert.equal(coveredBody.shouldPrompt, true);
    assert.equal(coveredBody.seenVersion, "1.5.54");
    assert.equal(releaseFetches, 0);
    assert.equal(compareFetches, 0);

    // 2. Older upgrade 1.5.47 -> 1.5.56 spans unbundled 1.5.48 -> fetches releases + enriches 1.5.48 via compare API.
    fs.writeFileSync(configPath, JSON.stringify({ whatsNewSeenVersion: "1.5.47" }, null, 2));
    const gapRes = await fetch(
      `${srv.baseUrl}/functions/tokentracker-whats-new?mode=since&bundled=1.5.56,1.5.55`,
    );
    const gapBody = await gapRes.json();
    assert.equal(gapBody.shouldPrompt, true);
    assert.equal(releaseFetches, 1);
    assert.equal(compareFetches, 1);
    const enriched48 = gapBody.entries.find((e) => e.version === "1.5.48");
    assert.ok(enriched48, "compare-only 1.5.48 should be enriched and included");
    assert.equal(enriched48.items[0].text, "limits: keep cached quota after sleep");
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseReleaseBody drops pure-noise releases while retaining compareRange for enrichment", () => {
  const ciOnlyBody = [
    "## What's Changed",
    "* ci: rebuild Windows installers by @bot in https://github.com/xiufengsun/TokenTracker/pull/1300",
    "* test: stabilize timing flake by @alice in https://github.com/xiufengsun/TokenTracker/pull/1301",
    "",
    "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.55...v1.5.56",
  ].join("\n");
  const parsed = parseReleaseBody(ciOnlyBody);
  assert.equal(parsed.hasNotes, false);
  assert.deepEqual(parsed.items, []);
  assert.deepEqual(parsed.compareRange, {
    base: "v1.5.55",
    head: "v1.5.56",
    key: "v1.5.55...v1.5.56",
  });
});

test("enrichEmptyReleases merges compare results into concurrently refreshed release snapshots", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-whats-new-race-"));
  const cachePath = path.join(tmpDir, "releases-cache.json");
  let clock = 1_000_000;
  let releaseCall = 0;
  let releaseCompare;
  const compareReady = new Promise((resolve) => {
    releaseCompare = resolve;
  });
  let compareStarted;
  const waitCompareStarted = new Promise((resolve) => {
    compareStarted = resolve;
  });

  const service = createWhatsNewService({
    cachePath,
    now: () => clock,
    fetchImpl: async (url) => {
      if (String(url).includes("/compare/")) {
        compareStarted();
        await compareReady;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            commits: [{ commit: { message: "fix(sync): flush queue on wake" } }],
          }),
        };
      }
      releaseCall += 1;
      const list =
        releaseCall === 1
          ? [
              {
                tag_name: "v1.5.51",
                body: "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.50...v1.5.51",
              },
            ]
          : [
              { tag_name: "v1.5.57", body: "Refreshed latest release." },
              {
                tag_name: "v1.5.51",
                body: "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.50...v1.5.51",
              },
            ];
      return { ok: true, status: 200, json: async () => list };
    },
  });

  try {
    const initial = await service.getReleases({ currentVersion: "1.5.51" });
    const enrichPromise = service.enrichEmptyReleases(initial.releases);
    await waitCompareStarted;

    // Concurrent release refresh completes while compare is still in flight.
    clock += 10_000;
    const refreshed = await service.getReleases({
      currentVersion: "1.5.57",
      forceRefresh: true,
    });
    assert.equal(refreshed.releases[0].version, "1.5.57");

    releaseCompare();
    const enriched = await enrichPromise;
    assert.equal(enriched[0].hasNotes, true);

    // Next cache hit must keep the refreshed 1.5.57 list AND the persisted compare cache.
    const cachedAfter = await service.getReleases({ currentVersion: "1.5.57" });
    assert.equal(cachedAfter.releases[0].version, "1.5.57");
    const disk = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    assert.equal(disk.releases[0].version, "1.5.57");
    assert.ok(disk.compareCache["v1.5.50...v1.5.51"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("local API guards corrupted config.json, ignores machineId-only fresh installs, detects bundle gaps, and flags incomplete lookups", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-whats-new-hardening-"));
  const queuePath = path.join(tmpDir, "queue.jsonl");
  const configPath = path.join(tmpDir, "config.json");
  const cachePath = path.join(tmpDir, "releases-cache.json");

  let releaseFetches = 0;
  let compareStatus = 403;
  let releasesFail = false;

  const service = createWhatsNewService({
    cachePath,
    fetchImpl: async (url) => {
      if (String(url).includes("/compare/")) {
        if (compareStatus !== 200) {
          return { ok: false, status: compareStatus, json: async () => ({}) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            commits: [{ commit: { message: "feat(dashboard): gap version commit" } }],
          }),
        };
      }
      releaseFetches += 1;
      if (releasesFail) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [
          { tag_name: "v1.5.58", body: "Latest bundled release." },
          {
            tag_name: "v1.5.57",
            body: "**Full Changelog**: https://github.com/xiufengsun/TokenTracker/compare/v1.5.56...v1.5.57",
          },
        ],
      };
    },
  });

  const srv = await startTestServer({
    queuePath,
    trackerDataDir: tmpDir,
    serverVersion: "1.5.58",
    whatsNewService: service,
  });

  try {
    // 1. Fresh install with machineId written by startup heartbeat but no queue.jsonl stays fresh.
    fs.writeFileSync(configPath, JSON.stringify({ machineId: "heartbeat-id" }, null, 2));
    const freshWithMachineId = await fetch(
      `${srv.baseUrl}/functions/tokentracker-whats-new?mode=since&bundled=1.5.58`,
    );
    const freshBody = await freshWithMachineId.json();
    assert.equal(freshBody.isFreshInstall, true);
    assert.equal(freshBody.shouldPrompt, false);
    assert.equal(releaseFetches, 0);

    // 2. Malformed config.json must NOT be overwritten by POST /ack.
    const authRes = await fetch(`${srv.baseUrl}/api/local-auth`);
    const { token } = await authRes.json();
    const corruptRaw = '{"deviceToken":"keep-me", broken';
    fs.writeFileSync(configPath, corruptRaw, "utf8");
    const corruptAck = await fetch(`${srv.baseUrl}/functions/tokentracker-whats-new/ack`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.baseUrl,
        "x-tokentracker-local-auth": token,
      },
      body: JSON.stringify({ version: "1.5.58" }),
    });
    assert.equal(corruptAck.status, 500);
    assert.equal(fs.readFileSync(configPath, "utf8"), corruptRaw);

    // 3. Gap in bundled versions (1.5.56 -> 1.5.58 missing 1.5.57) must NOT skip remote fetch,
    //    and a 403 Compare lookup on 1.5.57 marks response incomplete=true.
    fs.writeFileSync(configPath, JSON.stringify({ whatsNewSeenVersion: "1.5.56" }, null, 2));
    const gapRes = await fetch(
      `${srv.baseUrl}/functions/tokentracker-whats-new?mode=since&bundled=1.5.58,1.5.56`,
    );
    const gapBody = await gapRes.json();
    assert.equal(releaseFetches, 1);
    assert.equal(gapBody.incomplete, true);

    // 4. Stale cache that misses an unbundled currentVersion (1.5.59) marks incomplete=true.
    releasesFail = true;
    const staleMissRes = await fetch(
      `${srv.baseUrl}/functions/tokentracker-whats-new?mode=since&current=1.5.59&refresh=1&bundled=1.5.58,1.5.56`,
    );
    const staleMissBody = await staleMissRes.json();
    assert.equal(staleMissBody.stale, true);
    assert.equal(staleMissBody.incomplete, true);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("local API persists wrapped announcement year monotonically with auth and key validation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-wrapped-ack-"));
  const queuePath = path.join(tmpDir, "queue.jsonl");
  const srv = await startTestServer({ queuePath, trackerDataDir: tmpDir, serverVersion: "1.5.62" });
  try {
    const key = "tokentracker-wrapped-announced-year.1a2b3c";
    const initial = await fetch(`${srv.baseUrl}/functions/tokentracker-wrapped/announced?key=${key}`);
    assert.deepEqual(await initial.json(), { ok: true, year: 0 });

    const badKey = await fetch(`${srv.baseUrl}/functions/tokentracker-wrapped/announced?key=bad_key`);
    assert.equal(badKey.status, 400);

    const unauthorized = await fetch(`${srv.baseUrl}/functions/tokentracker-wrapped/announced`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.baseUrl },
      body: JSON.stringify({ key, year: 2026 }),
    });
    assert.equal(unauthorized.status, 401);

    const authRes = await fetch(`${srv.baseUrl}/api/local-auth`);
    const { token } = await authRes.json();
    const post = (body) =>
      fetch(`${srv.baseUrl}/functions/tokentracker-wrapped/announced`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: srv.baseUrl,
          "x-tokentracker-local-auth": token,
        },
        body: JSON.stringify(body),
      });

    assert.deepEqual(await (await post({ key, year: 2026 })).json(), { ok: true, year: 2026 });
    assert.deepEqual(await (await post({ key, year: 2025 })).json(), { ok: true, year: 2026 });
    assert.equal((await post({ key: "invalid!", year: 2026 })).status, 400);
    assert.equal((await post({ key, year: 1999 })).status, 400);

    const reloaded = await fetch(`${srv.baseUrl}/functions/tokentracker-wrapped/announced?key=${key}`);
    assert.deepEqual(await reloaded.json(), { ok: true, year: 2026 });

    const toolbarKey = "tokentracker-wrapped-toolbar-year.1a2b3c";
    assert.deepEqual(await (await post({ key: toolbarKey, year: 2026 })).json(), { ok: true, year: 2026 });
    const toolbarReloaded = await fetch(`${srv.baseUrl}/functions/tokentracker-wrapped/announced?key=${toolbarKey}`);
    assert.deepEqual(await toolbarReloaded.json(), { ok: true, year: 2026 });
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
